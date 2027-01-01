import type { RuntimeAdapter, CompiledSQL } from "./adapter.js";
import { fail } from "../shared/index.js";

const brand = Symbol("SQL");

/**
 * Sentinel marking an unquoted identifier inside a fragment string.
 * Replaced by `dialect.quote(name)` in `compileRaw`, so identifiers can nest
 * inside any `sql` template and be quoted only when the dialect is known.
 */
const IDENT = "\x00ID:";
const IDENT_END = "\x00";
const IDENT_RE = new RegExp(`${IDENT}([^${IDENT_END}]*)${IDENT_END}`, "g");
const ident = (name: string): string => IDENT + name + IDENT_END;

export interface SqlQuery {
  readonly strings: readonly string[];
  readonly values: readonly unknown[];
  readonly [brand]: true;
}

function isSql(value: unknown): value is SqlQuery {
  return typeof value === "object" && value !== null && (value as SqlQuery)[brand] === true;
}

function isTemplateStrings(value: unknown): value is TemplateStringsArray {
  return Array.isArray(value) && Object.hasOwn(value, "raw");
}

function freeze(strings: readonly string[], values: readonly unknown[]): SqlQuery {
  return Object.freeze({
    strings: Object.freeze(strings),
    values: Object.freeze(values),
    [brand]: true as const,
  });
}

// ─── Overload 1: tagged template (existing behavior) ───────────────────────
// sql`SELECT * FROM t WHERE id = ${id}`
// ──────────────────────────────────────────────────────────────────────────────

function composeTemplate(strings: TemplateStringsArray, values: unknown[]): SqlQuery {
  const fragments: string[] = [strings[0]];
  const parameters: unknown[] = [];
  for (let i = 0; i < values.length; i++) {
    const value = values[i];
    if (isSql(value)) {
      fragments[fragments.length - 1] += value.strings[0];
      for (let j = 0; j < value.values.length; j++) {
        parameters.push(value.values[j]);
        fragments.push(value.strings[j + 1]);
      }
    } else {
      parameters.push(value);
      fragments.push("");
    }
    fragments[fragments.length - 1] += strings[i + 1];
  }
  return freeze(fragments, parameters);
}

// ─── Overload 2: identifier ───────────────────────────────────────────────────
// sql("col")          → "col" (quoted by dialect), quoted at compile time
// sql("schema.table") → "schema"."table" (or backticks on backtick-style dialects)
// ──────────────────────────────────────────────────────────────────────────────

function makeIdentifier(name: string): SqlQuery {
  if (typeof name !== "string" || name.length === 0) {
    fail("Identifier must be a non-empty string");
  }
  // A dotted identifier quotes each segment separately.
  return freeze([name.split(".").map(ident).join(".")], []);
}

// ─── Overload 3 & 4: row values (INSERT) ───────────────────────────────────────
// sql({ a: 1, b: 2 })                 → ("a","b") VALUES ($1,$2)
// sql([{a:1,b:2},{a:3,b:4}])          → ("a","b") VALUES ($1,$2),($3,$4)
// sql(row, "a", "b")                   → pick only the listed columns
// ──────────────────────────────────────────────────────────────────────────────

function columnsFromRows(rows: readonly Record<string, unknown>[]): string[] {
  const seen = new Set<string>();
  const cols: string[] = [];
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (!seen.has(key)) {
        seen.add(key);
        cols.push(key);
      }
    }
  }
  return cols;
}

function makeRowValues(rows: readonly Record<string, unknown>[], columns: readonly string[]): SqlQuery {
  if (rows.length === 0) {
    fail("sql(row): expected at least one row");
  }
  const cols = columns.length > 0 ? columns : columnsFromRows(rows);
  if (cols.length === 0) {
    fail("sql(row): no columns to insert");
  }
  // s0: `("col1","col2") VALUES (` — column names carried as identifier sentinels.
  const strings: string[] = ["(" + cols.map(ident).join(",") + ") VALUES ("];
  const values: unknown[] = [];
  rows.forEach((row, r) => {
    if (r > 0) {
      strings.push("), (");
    }
    cols.forEach((col, c) => {
      if (c > 0) {
        strings.push(",");
      }
      values.push(row[col]);
    });
  });
  strings.push(")");
  return freeze(strings, values);
}

// ─── Public overloads ─────────────────────────────────────────────────────────

export function sql(strings: TemplateStringsArray, ...values: unknown[]): SqlQuery;
export function sql(name: string): SqlQuery;
export function sql(row: Record<string, unknown>, ...columns: string[]): SqlQuery;
export function sql(rows: readonly Record<string, unknown>[], ...columns: string[]): SqlQuery;
export function sql(input: unknown, ...rest: unknown[]): SqlQuery {
  if (isTemplateStrings(input)) {
    return composeTemplate(input, rest);
  }
  // Identifier: a bare string.
  if (typeof input === "string") {
    return makeIdentifier(input);
  }
  // Row values: a single object or an array of objects.
  if (typeof input === "object" && input !== null) {
    const rows = Array.isArray(input) ? (input as readonly Record<string, unknown>[]) : [input as Record<string, unknown>];
    return makeRowValues(rows, rest as string[]);
  }
  return fail("Use sql as a tagged template, with a string identifier, or with a row object");
}

export function rawQuery(query: SqlQuery | TemplateStringsArray, values: unknown[]): SqlQuery {
  if (isSql(query)) {
    if (values.length) {
      fail("Unexpected raw query parameters");
    }
    return query;
  }
  // Only tagged templates (TemplateStringsArray) are accepted here; a bare string would be
  // ambiguous with the sql("identifier") overload and must be rejected to keep injection safety.
  if (!isTemplateStrings(query)) {
    fail("Use sql as a tagged template");
  }
  return sql(query, ...values);
}

export function compileRaw(adapter: RuntimeAdapter, query: SqlQuery): CompiledSQL {
  const d = adapter.dialect;
  const values = query.values.map((value) => {
    if (value === undefined || typeof value === "function" || typeof value === "symbol") {
      fail("Invalid SQL parameter");
    }
    if (typeof value === "number" && !Number.isFinite(value)) {
      fail("SQL number must be finite");
    }
    if (value instanceof Date || typeof value === "boolean") {
      return d.encode(
        {
          name: "parameter",
          type: value instanceof Date ? "datetime" : "boolean",
          nullable: false,
          primary: false,
          auto: false,
          unique: false,
        },
        value,
      );
    }
    if (value !== null && typeof value === "object" && !(value instanceof Uint8Array)) {
      fail("SQL object parameters must be explicitly serialized");
    }
    return value;
  });
  const text = query.strings
    .map((fragment, i) => {
      // Expand identifier sentinels into dialect-quoted identifiers.
      const expanded = fragment.replace(IDENT_RE, (_match, name: string) => d.quote(name));
      return expanded + (i < values.length ? d.parameter(i + 1) : "");
    })
    .join("");
  return { text, values };
}

export interface RawClient {
  $queryRaw<T = unknown>(query: SqlQuery | TemplateStringsArray, ...values: unknown[]): Promise<T>;
  $executeRaw(query: SqlQuery | TemplateStringsArray, ...values: unknown[]): Promise<number>;
}
