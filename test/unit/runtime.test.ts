// Runtime unit tests that don't depend on a database: sql fragments, identifier quoting, and migration providers.
import { readFileSync, readdirSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, test } from "bun:test";
import { DbNull, JsonNull, OrmError, sql } from "../../src/index.js";
import { compileRaw } from "../../src/core/raw.js";
import { quoteIdentifier } from "../../src/shared/index.js";
import { quoteMysqlIdentifier } from "../../src/adapters/mysql/driver.js";
import { columnChanges, structuralIndexKey } from "../../src/migrations/provider.js";
import { providerFor } from "../../src/adapters/registry.js";

const validation = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(OrmError);
    expect((error as OrmError).code).toBe("VALIDATION");
    return;
  }
  throw new Error("expected a VALIDATION error");
};

describe("sql fragments", () => {
  // Collect values in order and flatten nested fragments
  test("collects values in order and flattens nested fragments", () => {
    const inner = sql`b = ${2} AND c = ${3}`;
    const query = sql`SELECT * FROM t WHERE a = ${1} AND ${inner} AND d = ${4}`;
    expect(query.strings).toEqual(["SELECT * FROM t WHERE a = ", " AND b = ", " AND c = ", " AND d = ", ""]);
    expect(query.values).toEqual([1, 2, 3, 4]);
    expect(Object.isFrozen(query)).toBeTrue();
  });

  // sql accepts tagged templates, string identifiers, and row objects; anything else fails.
  test("rejects non-string, non-object, non-template input", () => {
    validation(() => {
      return (sql as any)(123);
    });
    validation(() => {
      return (sql as any)(null);
    });
  });

  // sql("name") produces an unquoted identifier sentinel (quoted later by the dialect).
  test('sql("name") produces an identifier sentinel', () => {
    const query = sql("app_User");
    expect(query.strings).toEqual(["\x00ID:app_User\x00"]);
    expect(query.values).toEqual([]);
  });

  // sql({...}) expands into a row-value fragment with bound parameters.
  test("sql({...}) expands into a row-value fragment", () => {
    const query = sql({ a: 1, b: "x" });
    expect(query.strings).toEqual(["(\x00ID:a\x00,\x00ID:b\x00) VALUES (", ",", ")"]);
    expect(query.values).toEqual([1, "x"]);
  });

  // Row-value fragments interleave identifiers and parameters across one or many rows.
  test("row-value fragments keep multi-row and column-picked order", () => {
    const many = sql([
      { a: 1, b: "x" },
      { a: 2, b: "y" },
    ]);
    expect(many.strings).toEqual(["(\x00ID:a\x00,\x00ID:b\x00) VALUES (", ",", "), (", ",", ")"]);
    expect(many.values).toEqual([1, "x", 2, "y"]);
    const picked = sql({ a: 1, b: "x" }, "b");
    expect(picked.strings).toEqual(["(\x00ID:b\x00) VALUES (", ")"]);
    expect(picked.values).toEqual(["x"]);
  });

  // Dotted identifiers quote each segment separately; empty names and row lists are rejected.
  test("dotted identifiers and empty inputs", () => {
    const query = sql("public.app_User");
    expect(query.strings).toEqual(["\x00ID:public\x00.\x00ID:app_User\x00"]);
    expect(query.values).toEqual([]);
    validation(() => {
      return sql("");
    });
    validation(() => {
      return sql([]);
    });
  });

  // compileRaw expands identifier sentinels with the dialect's quoting and keeps parameter order.
  test("compileRaw expands identifiers and placeholders per dialect", () => {
    const query = sql`INSERT INTO ${sql("app_User")} ${sql({ email: "a@x.com", age: 18 })} WHERE age > ${10}`;
    const pg = compileRaw({ dialect: { quote: (name: string) => `"${name}"`, parameter: (i: number) => `$${i}` } } as any, query);
    expect(pg.text).toBe('INSERT INTO "app_User" ("email","age") VALUES ($1,$2) WHERE age > $3');
    expect(pg.values).toEqual(["a@x.com", 18, 10]);
    const mysql = compileRaw({ dialect: { quote: (name: string) => `\`${name}\``, parameter: () => "?" } } as any, query);
    expect(mysql.text).toBe("INSERT INTO `app_User` (`email`,`age`) VALUES (?,?) WHERE age > ?");
    expect(mysql.values).toEqual(["a@x.com", 18, 10]);
  });
});

describe("identifiers", () => {
  // ANSI and MySQL identifier quoting escapes embedded quotes
  test("ANSI and MySQL quoting escape embedded quotes", () => {
    expect(quoteIdentifier("User")).toBe('"User"');
    expect(quoteIdentifier('a"b')).toBe('"a""b"');
    expect(quoteMysqlIdentifier("User")).toBe("`User`");
    expect(quoteMysqlIdentifier("a`b")).toBe("`a``b`");
  });
});

describe("json null markers", () => {
  // DbNull and JsonNull are distinct frozen sentinel objects
  test("DbNull and JsonNull are distinct frozen sentinels", () => {
    expect(DbNull).not.toBe(JsonNull);
    expect(Object.isFrozen(DbNull)).toBeTrue();
    expect(Object.isFrozen(JsonNull)).toBeTrue();
  });
});

describe("migration providers", () => {
  // providerFor selects the migration provider based on URL
  test("providerFor picks the provider from the url", async () => {
    expect((await providerFor("postgresql://u:p@h/db")).id).toBe("postgresql");
    expect((await providerFor("mysql://u:p@h/db")).id).toBe("mysql");
    await expect(providerFor("mongodb://h/db")).rejects.toThrow();
    await expect(providerFor("file:./dev.db")).rejects.toThrow();
  });

  // Each provider's parameter placeholders and identifier quoting
  test("placeholders and quoting per provider", async () => {
    expect((await providerFor("postgresql://h/db")).param(3)).toBe("$3");
    expect((await providerFor("mysql://h/db")).param(3)).toBe("?");
    expect((await providerFor("mysql://h/db")).quote("t")).toBe("`t`");
    expect((await providerFor("postgresql://h/db")).quote("t")).toBe('"t"');
  });

  const column = (over: Record<string, unknown> = {}) => {
    return {
      name: "c",
      type: "INTEGER",
      nullable: false,
      default: null,
      auto: false,
      definition: "c INTEGER",
      ...over,
    } as any;
  };

  // columnChanges reports each column attribute that differs
  test("columnChanges reports each attribute that differs", () => {
    expect(columnChanges(column(), column(), true)).toEqual([]);
    expect(columnChanges(column(), column({ type: "integer" }), true)).toEqual([]);
    expect(columnChanges(column(), column({ type: "TEXT", nullable: true }), true)).toEqual(["type", "nullability"]);
    expect(columnChanges(column(), column({ default: "1", auto: true }), true)).toEqual(["default", "autoincrement"]);
  });

  // columnChanges only compares column definition text when asked
  test("columnChanges falls back to the definition only when asked", () => {
    const other = column({ definition: "c INTEGER CHECK (c > 0)" });
    expect(columnChanges(column(), other, true)).toEqual(["definition"]);
    expect(columnChanges(column(), other, false)).toEqual([]);
  });

  // structuralIndexKey distinguishes index name, uniqueness and column order
  test("structuralIndexKey distinguishes name, uniqueness and column order", () => {
    const index = (over: Record<string, unknown> = {}) => {
      return { name: "i", unique: false, columns: ["a", "b"], definition: "", ...over } as any;
    };
    expect(structuralIndexKey(index())).toBe(structuralIndexKey(index({ definition: "whatever" })));
    expect(structuralIndexKey(index())).not.toBe(structuralIndexKey(index({ unique: true })));
    expect(structuralIndexKey(index())).not.toBe(structuralIndexKey(index({ columns: ["b", "a"] })));
  });
});

// ─── Public API surface guards ─────────────────────────────────────────────
// Documentation tables must match actual source exports; helpers marked @internal in schema are not part of the documented surface.
const readSource = (relative: string): string => {
  return readFileSync(new URL(relative, import.meta.url), "utf8");
};
const declaredSymbols = (file: string): Set<string> => {
  const text = readSource(file);
  const names = new Set<string>();
  for (const match of text.matchAll(/export\s+(?:type\s+)?\{([^}]*)\}/g)) {
    for (const part of match[1].split(",")) {
      const name = part
        .trim()
        .replace(/^type\s+/, "")
        .split(/\s+as\s+/)
        .pop()!
        .trim();
      if (/^[A-Za-z_$][\w$]*$/.test(name)) {
        names.add(name);
      }
    }
  }
  for (const match of text.matchAll(/export\s+(?:declare\s+)?(?:type|interface|class|function|const|let|var)\s+([A-Za-z_$][\w$]*)/g)) {
    names.add(match[1]);
  }
  return names;
};
const internalSymbols = (file: string): Set<string> => {
  const names = new Set<string>();
  const text = readSource(file);
  // Match within a single JSDoc block: must not cross the first */, otherwise @internal in the file header comment would be falsely attributed to later exports.
  const pattern = /\/\*\*((?:[^*]|\*(?!\/))*)\*\/\s*export\s+(?:type\s+|interface\s+|class\s+|function\s+|const\s+|let\s+|var\s+)?([A-Za-z_$][\w$]*)/g;
  for (const match of text.matchAll(pattern)) {
    if (match[1].includes("@internal")) {
      names.add(match[2]);
    }
  }
  return names;
};
const documentedSymbols = (file: string, section: string): Set<string> => {
  const text = readSource(file);
  const marker = `<!-- exports:${section} -->`;
  const start = text.indexOf(marker);
  if (start < 0) {
    throw new Error(`missing export markers for ${section} in ${file}`);
  }
  const contentStart = start + marker.length;
  // Each section ends at the next exports marker (including the trailing exports:end).
  const nextMarker = text.indexOf("<!-- exports:", contentStart);
  const end = nextMarker < 0 ? text.length : nextMarker;
  const names = new Set<string>();
  for (const line of text.slice(contentStart, end).split("\n")) {
    const match = /^\|\s*`((?:type\s+)?[A-Za-z_$][\w$]*)`\s*\|/.exec(line.trim());
    if (match) {
      names.add(match[1].replace(/^type\s+/, ""));
    }
  }
  return names;
};
const publicSymbols = (file: string, internalFiles: readonly string[] = [file]): string[] => {
  const declared = declaredSymbols(file);
  for (const internalFile of internalFiles) {
    for (const name of internalSymbols(internalFile)) {
      declared.delete(name);
    }
  }
  return [...declared].sort();
};

const sourceRoot = fileURLToPath(new URL("../../src/", import.meta.url));
const sourceFiles = readdirSync(sourceRoot, { recursive: true })
  .map(String)
  .filter((file) => {
    return file.endsWith(".ts");
  })
  .map((file) => {
    return resolve(sourceRoot, file);
  });
const sourceSet = new Set(sourceFiles);
const runtimeGraph = (): Map<string, string[]> => {
  const graph = new Map<string, string[]>();
  for (const file of sourceFiles) {
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
    const dependencies = new Set<string>();
    for (const statement of source.statements) {
      let specifier: string | undefined;
      let runtime = false;
      if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
        specifier = statement.moduleSpecifier.text;
        const clause = statement.importClause;
        runtime =
          !clause ||
          (!clause.isTypeOnly &&
            (!!clause.name ||
              !clause.namedBindings ||
              ts.isNamespaceImport(clause.namedBindings) ||
              !clause.namedBindings.elements.length ||
              clause.namedBindings.elements.some((element) => {
                return !element.isTypeOnly;
              })));
      } else if (ts.isExportDeclaration(statement) && statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)) {
        specifier = statement.moduleSpecifier.text;
        runtime =
          !statement.isTypeOnly &&
          (!statement.exportClause ||
            ts.isNamespaceExport(statement.exportClause) ||
            !statement.exportClause.elements.length ||
            statement.exportClause.elements.some((element) => {
              return !element.isTypeOnly;
            }));
      }
      if (!runtime || !specifier?.startsWith(".")) {
        continue;
      }
      const dependency = resolve(dirname(file), specifier.replace(/\.js$/, ".ts"));
      if (sourceSet.has(dependency)) {
        dependencies.add(dependency);
      }
    }
    graph.set(file, [...dependencies]);
  }
  return graph;
};

describe("source dependency boundaries", () => {
  test("internal implementations bypass the schema entrypoint", () => {
    const graph = runtimeGraph();
    const schemaEntry = resolve(sourceRoot, "schema/index.ts");
    const offenders = [...graph]
      .filter(([file, dependencies]) => {
        return file !== schemaEntry && dependencies.includes(schemaEntry);
      })
      .map(([file]) => {
        return relative(sourceRoot, file);
      });
    expect(offenders).toEqual([]);
  });

  test("the static runtime dependency graph is acyclic", () => {
    const graph = runtimeGraph();
    const complete = new Set<string>();
    const active = new Set<string>();
    const stack: string[] = [];
    const cycles: string[][] = [];
    const visit = (file: string) => {
      if (complete.has(file)) {
        return;
      }
      if (active.has(file)) {
        const start = stack.indexOf(file);
        cycles.push([...stack.slice(start), file].map((item) => relative(sourceRoot, item)));
        return;
      }
      active.add(file);
      stack.push(file);
      for (const dependency of graph.get(file) ?? []) {
        visit(dependency);
      }
      stack.pop();
      active.delete(file);
      complete.add(file);
    };
    for (const file of graph.keys()) {
      visit(file);
    }
    expect(cycles).toEqual([]);
  });
});

describe("dialect-agnostic standard layers", () => {
  // core / migrations / query / schema / shared only describe "standard capabilities",
  // they must not embed any database dialect knowledge: no dialect names or dialect-specific syntax, and no direct dependency on specific dialects or drivers.
  const standardDirs = ["core", "migrations", "query", "schema", "shared"] as const;
  const standardFiles = (): string[] => {
    const files: string[] = [];
    for (const dir of standardDirs) {
      const root = resolve(sourceRoot, dir);
      for (const entry of readdirSync(root, { recursive: true })) {
        const file = resolve(root, String(entry));
        if (file.endsWith(".ts")) {
          files.push(file);
        }
      }
    }
    return files;
  };
  const moduleSpecifiers = (file: string): string[] => {
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
    const specifiers: string[] = [];
    for (const statement of source.statements) {
      if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
        specifiers.push(statement.moduleSpecifier.text);
      } else if (ts.isExportDeclaration(statement) && statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)) {
        specifiers.push(statement.moduleSpecifier.text);
      }
    }
    return specifiers;
  };
  // Dialect product names (including the postgres prefix forms postgres / postgresql).
  const dialectName = /\b(mysql|mariadb|postgres)\w*/gi;
  // SQL syntax that belongs to a specific dialect.
  const dialectSyntax = /\b(AUTO_INCREMENT|BIGSERIAL|ILIKE|PRAGMA|LAST_INSERT_ID|ON\s+DUPLICATE\s+KEY|ENGINE\s*=\s*\w+|WITHOUT\s+TIME\s+ZONE)\b/gi;
  const driverPackages = ["pg", "mariadb", "mysql2"];

  test("the standard layers name no database product", () => {
    const offenders: string[] = [];
    for (const file of standardFiles()) {
      for (const match of readFileSync(file, "utf8").matchAll(dialectName)) {
        offenders.push(`${relative(sourceRoot, file)}: ${match[0]}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("the standard layers contain no dialect-only syntax", () => {
    const offenders: string[] = [];
    for (const file of standardFiles()) {
      for (const match of readFileSync(file, "utf8").matchAll(dialectSyntax)) {
        offenders.push(`${relative(sourceRoot, file)}: ${match[0]}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("the standard layers depend on no dialect or driver", () => {
    const offenders: string[] = [];
    for (const file of standardFiles()) {
      const owner = relative(sourceRoot, file);
      for (const specifier of moduleSpecifiers(file)) {
        if (driverPackages.includes(specifier)) {
          offenders.push(`${owner} -> ${specifier}`);
          continue;
        }
        const match = /(^|\/)adapters\/(.+)\.js$/.exec(specifier);
        if (!match) {
          continue;
        }
        // Only the migrations layer at the CLI edge is allowed to dispatch by URL, and only through registry.
        const allowed = match[2] === "registry" && owner.startsWith("migrations" + "/");
        if (!allowed) {
          offenders.push(`${owner} -> ${specifier}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe("documented entrypoints match real exports", () => {
  const entries = [
    ["root", "../../src/index.ts", ["../../src/index.ts"]],
    ["schema", "../../src/schema/index.ts", ["../../src/schema/index.ts", "../../src/schema/model.ts"]],
    ["migrations", "../../src/migrations/index.ts", ["../../src/migrations/index.ts"]],
  ] as const;
  for (const [section, source, internalFiles] of entries) {
    test(`en ${section}: docs symbols == public source exports`, () => {
      expect([...documentedSymbols("../../docs/reference/client-api.md", section)].sort()).toEqual(publicSymbols(source, internalFiles));
    });
    test(`zh ${section}: docs symbols == public source exports`, () => {
      expect([...documentedSymbols("../../docs/zh/reference/client-api.md", section)].sort()).toEqual(publicSymbols(source, internalFiles));
    });
  }

  test("core root symbols stay documented", () => {
    const en = documentedSymbols("../../docs/reference/client-api.md", "root");
    for (const name of ["internalCreateClient", "ClientOptions", "Client", "Schema"]) {
      expect(en.has(name)).toBe(true);
    }
  });
});
