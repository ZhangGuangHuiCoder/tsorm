// Row decoding and JSON encoding boundaries: timestamp, ultra-long decimal, negative zero, prototype chain / non-enumerable properties, and input immutability.
import { describe, expect, test } from "bun:test";
import { isDeepStrictEqual } from "node:util";
import { parseSchema, type Column, type Table } from "../../src/schema/index.js";
import { decode, decodeNormalizedRow, encodeJson, type JsonDefinition } from "../../src/shared/index.js";

type Outcome = { ok: true; value: unknown } | { ok: false; code?: string; message?: string };
const outcome = (fn: () => unknown): Outcome => {
  try {
    return { ok: true, value: fn() };
  } catch (error) {
    const e = error as { code?: string; message?: string };
    return { ok: false, code: e.code, message: e.message };
  }
};

const jsonDef: JsonDefinition = {
  root: { kind: "object", fields: { tag: { optional: false, shape: { kind: "primitive", name: "string" } } } },
  definitions: {},
};
const encode = (value: any) => encodeJson(jsonDef, value, false, "meta");

const base = parseSchema("model Q {\n id: int @id @auto\n score: number\n count: int\n amount: decimal(40, 2)\n big: bigint\n createdAt: datetime\n}").tables.Q;
const tsBase = parseSchema("model TS {\n id: int @id @auto\n createdAt: datetime\n}").tables.TS;
const tsTable: Table = {
  ...tsBase,
  columns: { ...tsBase.columns, createdAt: { ...tsBase.columns.createdAt, dateStorage: "timestamp" } as Column },
};
const ISO = new Date(Date.UTC(2024, 0, 1)).toISOString();

describe("JSON property validation boundaries", () => {
  test("own getters are rejected", () => {
    const value = {
      get tag() {
        return "x";
      },
    };
    expect(outcome(() => encode(value))).toEqual({ ok: false, code: "VALIDATION", message: "meta.tag: expected an enumerable data property" });
  });

  test("own non-enumerable properties are rejected", () => {
    const value: Record<string, unknown> = { tag: "x" };
    Object.defineProperty(value, "extra", { value: 1, enumerable: false, configurable: true });
    expect(outcome(() => encode(value))).toEqual({ ok: false, code: "VALIDATION", message: "meta.extra: expected an enumerable data property" });
  });

  test("objects with polluted prototypes are rejected at the plain-object check", () => {
    const value = Object.assign(Object.create({ inherited: 1 }), { tag: "x" });
    expect(outcome(() => encode(value))).toEqual({ ok: false, code: "VALIDATION", message: "meta: expected plain object" });
  });

  test("Object.create(null) is still treated as plain object, own property validation works normally", () => {
    const value = Object.assign(Object.create(null), { tag: "x" });
    expect(encode(value)).toBe('{"tag":"x"}');
  });

  test("__proto__ as own property from JSON.parse is rejected as unknown property", () => {
    const value = JSON.parse('{"tag":"x","__proto__":{"polluted":true}}');
    expect(outcome(() => encode(value))).toEqual({ ok: false, code: "VALIDATION", message: "meta.__proto__: unknown property" });
  });
});

describe("SQLite single-pass decoding boundaries", () => {
  test("integer milliseconds in timestamp columns decode to Date", () => {
    const row = { id: 1, createdAt: 1704067200000 };
    expect(decodeNormalizedRow(tsTable, structuredClone(row)).createdAt).toEqual(new Date(1704067200000));
  });

  test("ultra-long integer string decimals reuse scale for padding", () => {
    const row = { id: 1, score: 1, count: 1, amount: "123456789012345678901234567890", big: 1n, createdAt: null };
    expect(decodeNormalizedRow(base, structuredClone(row)).amount).toBe("123456789012345678901234567890.00");
  });

  test("negative zero is normalized to positive zero", () => {
    const row = { id: 1, score: -0, count: 1, amount: "1", big: 1n, createdAt: null };
    const result = decodeNormalizedRow(base, structuredClone(row));
    expect(Object.is(result.score, 0)).toBe(true);
  });

  test("bigint in number columns is normalized by safeInteger", () => {
    const row = { id: 1, score: 5n, count: 2, amount: "1", big: 3n, createdAt: null };
    expect(decodeNormalizedRow(base, structuredClone(row)).score).toBe(5);
  });

  test("decode and decodeNormalizedRow do not mutate their inputs", () => {
    const row = { id: 1, score: 1, count: 1, amount: "1", big: 1n, createdAt: ISO };
    const original = structuredClone(row);
    const decoded = decode(base, row, "inlineDates");
    expect(decoded).not.toBe(row);
    expect(isDeepStrictEqual(row, original)).toBe(true);
    const sqliteRow = { ...row };
    const sqliteOriginal = structuredClone(sqliteRow);
    expect(decodeNormalizedRow(base, sqliteRow)).not.toBe(sqliteRow);
    expect(isDeepStrictEqual(sqliteRow, sqliteOriginal)).toBe(true);
  });
});
