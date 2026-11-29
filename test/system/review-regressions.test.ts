import { describe, expect, test } from "bun:test";
import { parseTargets, sandbox, targets, type Sandbox, type Target } from "../helpers/databases.js";
import { createClient } from "../../src/core/client.js";
import { parseSchema, generateClient, SchemaError } from "../../src/schema/index.js";
import { checksIn, squash } from "../../src/migrations/diff.js";
import { diffModels, evaluateRisks } from "../../src/migrations/diff.js";
import { providerFor } from "../../src/adapters/registry.js";
import { mysql } from "../../src/adapters/mysql/index.js";
import { encode, decodeBigInt } from "../../src/shared/index.js";
import type { Connection } from "../../src/migrations/provider.js";

const invalidSchemas = [
  ["duplicate table mapping", 'model Item { id: int @id @@map("a") @@map("b") }'],
  ["duplicate composite key", "model Item { a: int b: int c: int @@id(a, b) @@id(b, c) }"],
  ["ignored relation mapping", 'model User { id: int @id } model Post { id: int @id author: User @map("author") }'],
  ["ignored relation updatedAt", "model User { id: int @id } model Post { id: int @id author: User @updatedAt }"],
  ["physical table collision", 'model A { id: int @id @@map("same") } model B { id: int @id @@map("same") }'],
  ["physical column collision", 'model A { id: int @id value: string @map("id") }'],
  ["junction table collision", 'model A { id: int @id bs: B[] } model B { id: int @id @@map("_A_bs") }'],
  ["history table collision", 'model Item { id: int @id @@map("_tsorm_migrations") }'],
  ["unterminated string length", "model Item { id: int @id name: string("],
  ["unterminated decimal", "model Item { id: int @id amount: decimal("],
  ["reserved imported type", "type Invalid = string model Item { id: int @id value: json<Invalid> }"],
  ["reserved TypeScript type", "type class = string model Item { id: int @id value: json<class> }"],
] as const;

/** Run `body` against every reachable server database with a fresh sandbox. */
const withSandbox = (body: (target: Target, box: Sandbox) => Promise<void>) => {
  return Promise.all(
    targets.map(async (target) => {
      const box = await sandbox(target);
      try {
        await body(target, box);
      } finally {
        await box.dispose();
      }
    }),
  );
};

describe("recursive schema review", () => {
  test.each(invalidSchemas)("rejects %s with a schema diagnostic", (_, source) => {
    expect(() => {
      return parseSchema(source);
    }).toThrow(SchemaError);
  });

  test("generated JSON shapes preserve own __proto__ properties", async () => {
    const schema = parseSchema("type Data = { __proto__: string } model Item { id: int @id @auto value: json<Data> }");
    const source = generateClient(schema);
    const expression = source.split("export const schema: Schema = ")[1].split(";\nexport const createClient")[0];
    const generated = new Function("return (" + expression + ")")();
    await withSandbox(async (_, box) => {
      const db = createClient(generated, { adapter: box.adapter(generated) });
      try {
        const value = JSON.parse('{"__proto__":"data"}');
        expect((await db.item.create({ data: { value } })).value).toEqual(value);
      } finally {
        await db.$close();
      }
    });
  });
});

describe("migration and numeric review", () => {
  test("risk-query failure stops the migration assessment", async () => {
    const error = new Error("database count unavailable");
    const conn = {
      provider: await providerFor("mysql://u:p@localhost/app"),
      query: async () => {
        throw error;
      },
    } as unknown as Connection;
    await expect(evaluateRisks(conn, [{ kind: "dropTable", table: "Item" }])).rejects.toBe(error);
  });

  test("decimal validation accepts leading zeros without inventing integer digits", () => {
    const column = parseSchema("model Item { id: int @id value: decimal(2, 2) }").tables.Item.columns.value;
    expect(encode(column, "00.12")).toBe("00.12");
    expect(() => {
      return encode(column, "01.12");
    }).toThrow();
  });

  test("bigint decoding refuses already-rounded unsafe number inputs", () => {
    expect(() => {
      return decodeBigInt(Number.MAX_SAFE_INTEGER + 1);
    }).toThrow();
    expect(decodeBigInt("9007199254740993")).toBe("9007199254740993");
  });
});

describe("extension and relation integration", () => {
  test("nested disconnect uses internal keys even when the target key is omitted", async () => {
    const schema = parseSchema("model Post { id: int @id @auto tags: Tag[] } model Tag { id: int @id @auto name: string @unique posts: Post[] @via(tags) }");
    await withSandbox(async (_, box) => {
      const base = createClient(schema, { adapter: box.adapter(schema) });
      try {
        const post = await base.post.create({ data: { tags: { create: { name: "a" } } } });
        const db = base.$extend({ omit: { tag: { id: true } } });
        await db.post.update({
          where: { id: post.id },
          data: { tags: { disconnect: { name: "a" } } },
        });
        expect(await base.post.findUnique({ where: { id: post.id }, include: { tags: true } })).toMatchObject({ tags: [] });
        expect(await base.tag.count()).toBe(1);
      } finally {
        await base.$close();
      }
    });
  });
});

describe("migration SQL normalization", () => {
  test("preserves whitespace inside SQL literals and quoted names", () => {
    expect(squash("  CHECK  (name IN ('a  b', 'c\n d'))  ")).toBe("CHECK (name IN ('a  b', 'c\n d'))");
    expect(squash('  "column  name"   =   1 ')).toBe('"column  name" = 1');
  });
  test("extracts consecutive checks using original offsets", () => {
    expect(checksIn("value TEXT CHECK   (length(value)  >  0) CHECK (value <> 'a  b')")).toEqual(["(length(value) > 0)", "(value <> 'a  b')"]);
  });
});

describe("virtual configuration validation", () => {
  test.each(
    [
      null,
      [],
      { item: null },
      {
        item: {
          invalid: {
            needs: [],
            compute: () => {
              return 1;
            },
          },
        },
      },
    ].map((value) => {
      return [value];
    }),
  )("invalid virtual map %# reports VALIDATION", async (virtuals) => {
    // Validation runs before any connection; the adapter is metadata only.
    const db = createClient(parseSchema("model Item { id: int @id }"), { adapter: mysql("mysql://u:p@localhost/app") });
    try {
      try {
        db.$extend({ virtuals } as any);
        throw new Error("Expected validation failure");
      } catch (error) {
        expect(error).toMatchObject({ code: "VALIDATION" });
      }
    } finally {
      await db.$close();
    }
  });
});

test("migration diff detects enum literals differing only in internal whitespace", async () => {
  await Promise.all(
    targets.map(async (target) => {
      // Two isolated schemas: one holds the pre-change enum, the other the post-change one.
      const before = await sandbox(target);
      const after = await sandbox(target);
      try {
        const provider = await providerFor(before.url);
        const beforeConn = await provider.connect(provider.parseDatasource(before.url, "."));
        const afterConn = await provider.connect(provider.parseDatasource(after.url, "."));
        try {
          for (const sql of provider.schemaDDL(parseSchema('model Item { id: int @id value: "a  b" | "c" }'))) {
            await beforeConn.script(sql);
          }
          for (const sql of provider.schemaDDL(parseSchema('model Item { id: int @id value: "a b" | "c" }'))) {
            await afterConn.script(sql);
          }
          expect(diffModels(await provider.introspect(beforeConn), await provider.introspect(afterConn)).empty).toBe(false);
        } finally {
          await beforeConn.close();
          await afterConn.close();
        }
      } finally {
        await before.dispose();
        await after.dispose();
      }
    }),
  );
});

describe("generated bigint identities without RETURNING", () => {
  // MySQL has no RETURNING, so generated ids come back through a read-back: the exact path that must not round big integers.
  test.each(["create", "createManyAndReturn"])("%s preserves generated ids above the safe number range", async (operation) => {
    if (!targets.includes("mysql")) {
      return;
    }
    const box = await sandbox("mysql");
    try {
      const schema = parseSchema("model Item { id: bigint @id @auto name: string }");
      const db = createClient(schema, { adapter: box.adapter(schema) });
      try {
        await db.$executeRaw`INSERT INTO \`Item\` (\`id\`, \`name\`) VALUES (${9007199254740993n}, ${"seed"})`;
        const result = operation === "create" ? await db.item.create({ data: { name: "created" } }) : (await db.item.createManyAndReturn({ data: [{ name: "created" }] }))[0];
        expect(result.id).toBe("9007199254740994");
      } finally {
        await db.$close();
      }
    } finally {
      await box.dispose();
    }
  });
});

describe("explicit database test target validation", () => {
  test.each(["", "unknown", "postgres,unknown"])("rejects invalid TEST_DATABASES: %s", (value) => {
    expect(() => {
      return parseTargets(value);
    }).toThrow("TEST_DATABASES");
  });
  test("deduplicates valid targets and preserves automatic detection when absent", () => {
    expect(parseTargets(" postgres,mysql,postgres ")).toEqual(["postgres", "mysql"]);
    expect(parseTargets(undefined)).toBeUndefined();
  });
});
