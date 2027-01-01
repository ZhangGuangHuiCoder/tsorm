// Raw SQL: parameter binding, injection protection, fragment composition and error mapping.
import { expect, test } from "bun:test";
import { sql } from "../../src/index.js";
import { eachDatabase, expectOrmError, makeUser } from "../helpers/client.js";

eachDatabase("raw sql", (ctx) => {
  const now = new Date("2026-01-01T00:00:00.000Z");
  const mysqlLike = () => {
    return ctx.target === "mysql" || ctx.target === "mariadb";
  };

  // $queryRaw binds interpolations as parameters
  test("$queryRaw binds interpolations as parameters", async () => {
    await makeUser(ctx.db, { email: "o'brien@x.com", name: "Quote" });
    const email = "o'brien@x.com";
    const rows = mysqlLike() ? await ctx.db.$queryRaw<{ name: string }[]>`SELECT name FROM \`app_User\` WHERE email = ${email}` : await ctx.db.$queryRaw<{ name: string }[]>`SELECT name FROM "app_User" WHERE email = ${email}`;
    expect(rows).toEqual([{ name: "Quote" }]);
  });

  // SQL injection attempts stay as inert values
  test("injection attempts stay inert values", async () => {
    await makeUser(ctx.db);
    const evil = "x' OR '1'='1";
    const rows = mysqlLike() ? await ctx.db.$queryRaw<unknown[]>`SELECT id FROM \`app_User\` WHERE email = ${evil}` : await ctx.db.$queryRaw<unknown[]>`SELECT id FROM "app_User" WHERE email = ${evil}`;
    expect(rows).toEqual([]);
  });

  // $executeRaw returns the affected row count
  test("$executeRaw returns the affected row count", async () => {
    await ctx.db.user.createMany({ data: [{ email: "a@x.com" }, { email: "b@x.com" }] });
    const affected = mysqlLike() ? await ctx.db.$executeRaw`UPDATE \`app_User\` SET name = ${"raw"} WHERE email LIKE ${"%@x.com"}` : await ctx.db.$executeRaw`UPDATE "app_User" SET name = ${"raw"} WHERE email LIKE ${"%@x.com"}`;
    expect(affected).toBe(2);
    expect(await ctx.db.user.count({ where: { name: "raw" } })).toBe(2);
  });

  // sql fragments compose and keep parameter order unchanged
  test("sql fragments compose and keep parameter order", async () => {
    await ctx.db.user.createMany({
      data: [
        { email: "a@x.com", age: 10 },
        { email: "b@x.com", age: 20 },
        { email: "c@x.com", age: 30 },
      ],
    });
    const low = sql`age >= ${15}`;
    const high = sql`age <= ${25}`;
    const query = mysqlLike() ? sql`SELECT email FROM \`app_User\` WHERE ${low} AND ${high}` : sql`SELECT email FROM "app_User" WHERE ${low} AND ${high}`;
    expect(await ctx.db.$queryRaw<{ email: string }[]>(query)).toEqual([{ email: "b@x.com" }]);
  });

  // Physical @map names in raw SQL
  test("@map names are the physical names in raw SQL", async () => {
    await ctx.db.product.create({ data: { sku: "MAPPED", price: 1 } });
    const rows = mysqlLike() ? await ctx.db.$queryRaw<{ product_sku: string }[]>`SELECT product_sku FROM app_products` : await ctx.db.$queryRaw<{ product_sku: string }[]>`SELECT product_sku FROM app_products`;
    expect(rows).toEqual([{ product_sku: "MAPPED" }]);
  });

  // Raw SQL rejects plain strings and invalid parameters
  test("raw SQL rejects plain strings and invalid parameters", async () => {
    await expectOrmError(ctx.db.$queryRaw("SELECT 1" as any), "VALIDATION");
    await expectOrmError(ctx.db.$queryRaw`SELECT ${undefined} AS v`, "VALIDATION");
    await expectOrmError(ctx.db.$queryRaw`SELECT ${Number.NaN} AS v`, "VALIDATION");
  });

  // Raw SQL database errors also map to OrmError codes
  test("raw SQL errors are mapped to OrmError codes", async () => {
    await makeUser(ctx.db, { email: "dup@x.com" });
    const insert = mysqlLike()
      ? ctx.db.$executeRaw`INSERT INTO \`app_User\` (email, role, createdAt, updatedAt) VALUES (${"dup@x.com"}, 'member', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
      : ctx.db.$executeRaw`INSERT INTO "app_User" (email, role, "createdAt", "updatedAt") VALUES (${"dup@x.com"}, 'member', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`;
    await expectOrmError(insert, "UNIQUE_CONSTRAINT");
  });

  // sql("identifier") quotes the name per dialect, so callers need no dialect branch
  test('sql("identifier") quotes dynamically without dialect branching', async () => {
    await ctx.db.user.createMany({
      data: [
        { email: "s1@x.com", age: 10 },
        { email: "s2@x.com", age: 30 },
        { email: "s3@x.com", age: 20 },
      ],
    });
    // Pick the sort column at runtime; sql("age") is quoted per dialect.
    const sortCol = "age";
    const rows = await ctx.db.$queryRaw<{ email: string }[]>`
      SELECT email FROM ${sql("app_User")} ORDER BY ${sql(sortCol)} DESC
    `;
    expect(rows).toEqual([{ email: "s2@x.com" }, { email: "s3@x.com" }, { email: "s1@x.com" }]);
  });

  // sql({...}) expands into a row-value list: ("col1","col2") VALUES ($1,$2)
  test("sql({...}) expands into a row-value INSERT", async () => {
    await ctx.db.$executeRaw`
      INSERT INTO ${sql("app_User")} ${sql({ email: "row@x.com", name: "Row", role: "member", age: 42, createdAt: now, updatedAt: now })}
    `;
    const users = await ctx.db.user.findMany({ where: { email: "row@x.com" } });
    expect(users).toEqual([expect.objectContaining({ email: "row@x.com", name: "Row", age: 42, role: "member" })]);
  });

  // sql([{...},{...}]) expands into a multi-row INSERT
  test("sql([{...},{...}]) expands into a bulk INSERT", async () => {
    const rows = [
      { email: "b1@x.com", name: "B1", role: "member" as const, createdAt: now, updatedAt: now },
      { email: "b2@x.com", name: "B2", role: "admin" as const, createdAt: now, updatedAt: now },
      { email: "b3@x.com", name: "B3", role: "member" as const, createdAt: now, updatedAt: now },
    ];
    await ctx.db.$executeRaw`INSERT INTO ${sql("app_User")} ${sql(rows)}`;
    const count = await ctx.db.user.count({ where: { email: { in: ["b1@x.com", "b2@x.com", "b3@x.com"] } } });
    expect(count).toBe(3);
  });

  // sql(row, "col", ...) picks only the listed columns
  test("sql(row, cols) picks a subset of columns", async () => {
    await ctx.db.$executeRaw`
      INSERT INTO ${sql("app_User")} ${sql({ email: "pick@x.com", name: "Pick", role: "member", age: 99, createdAt: now, updatedAt: now }, "email", "role", "createdAt", "updatedAt")}
    `;
    const users = await ctx.db.user.findMany({ where: { email: "pick@x.com" } });
    expect(users).toEqual([expect.objectContaining({ email: "pick@x.com", name: null, age: null, role: "member" })]);
  });

  // Identifiers, row values and bound values compose in one template without dialect branching.
  test("sql fragments compose identifiers, row values and parameters", async () => {
    await ctx.db.$executeRaw`
      INSERT INTO ${sql("app_User")} ${sql({ email: "mix@x.com", name: "Mix", role: "member", age: 42, createdAt: now, updatedAt: now })}
    `;
    const rows = await ctx.db.$queryRaw<{ email: string }[]>`
      SELECT email FROM ${sql("app_User")} WHERE ${sql("age")} > ${18} AND email = ${"mix@x.com"}
    `;
    expect(rows).toEqual([{ email: "mix@x.com" }]);
  });

  // Identifier interpolation is quoted, so injection attempts in names stay inert
  test('sql("identifier") prevents injection through names', async () => {
    await makeUser(ctx.db);
    const evil = 'age" DESC; DROP TABLE "app_User";--';
    // The whole string is treated as one (quoted) identifier; the DB rejects it as an unknown
    // column name instead of executing the embedded SQL. The table must still exist afterwards.
    await expectOrmError(ctx.db.$queryRaw<unknown[]>`SELECT id FROM ${sql("app_User")} ORDER BY ${sql(evil)}`, "DATABASE_ERROR");
    expect(await ctx.db.user.count()).toBe(1);
  });
});
