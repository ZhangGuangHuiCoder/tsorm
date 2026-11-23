/** Decode hot-path microbenchmark: quantify per-call overhead of row normalization and column traversal. */
import { parseSchema, type Table } from "../../src/schema/index.js";
import { bigintsAsText, decode as scalarDecode, decodeNormalizedRow, encodeJson, type JsonDefinition } from "../../src/shared/index.js";

const schema = parseSchema(`
model Row {
  id: int @id @auto
  name: string
  email: string
  age: int
  score: number
  active: boolean
  price: decimal(10, 2)
  big: bigint
  payload: string
  createdAt: datetime
}
`);
const table: Table = schema.tables.Row;

// Mixed rows: most lack bigint/decimal normalization, simulating a typical result set.
const rows: Record<string, unknown>[] = Array.from({ length: 20_000 }, (_, i) => {
  return {
    id: i,
    name: "name-" + i,
    email: "user" + i + "@example.com",
    age: 20 + (i % 50),
    score: i * 1.5,
    active: i % 2,
    price: String(i) + ".00",
    big: String(i),
    payload: "x".repeat(40),
    createdAt: new Date(Date.UTC(2024, 0, 1) + i * 1000).toISOString(),
  };
});

const N = rows.length;
// Number of repetitions can be given as the first CLI arg (useful for median over several runs); default is 40 iterations.
const argRuns = Number(process.argv[2]);
const ITER = Number.isSafeInteger(argRuns) && argRuns > 0 ? argRuns : 40;

function bench(name: string, fn: () => void): void {
  // Warm up
  for (let i = 0; i < 5; i++) {
    fn();
  }
  const start = performance.now();
  for (let i = 0; i < ITER; i++) {
    fn();
  }
  const ms = (performance.now() - start) / ITER;
  // ns/row = ms × 1e6 / sample count; keep two decimals so µs values don't round to indistinguishable ns.
  console.log(name.padEnd(40), ms.toFixed(2).padStart(8) + " ms/run", " ", ((ms * 1e6) / N).toFixed(1).padStart(7) + " ns/row");
}

// ─── Benchmark entries ──────────────────────────────────────────────────────
bench("scalarDecode (cached cols)", () => {
  for (const row of rows) {
    scalarDecode(table, row, "inlineDates");
  }
});

bench("sqlite-style full decode", () => {
  for (const row of rows) {
    decodeNormalizedRow(table, row);
  }
});

// MySQL/PG path: inline-decode datetime inside the column loop, no SQLite normalization.
bench("mysql-style inlineDates", () => {
  for (const row of rows) {
    scalarDecode(table, row, "inlineDates");
  }
});

// ─── bigintsAsText microbenchmark: rows that have bigint / rows that have none ─
const rowsWithBigint: Record<string, unknown>[] = Array.from({ length: N }, (_, i) => {
  return { id: i, a: "x", b: "y", c: BigInt(i) };
});
const rowsNoBigint: Record<string, unknown>[] = Array.from({ length: N }, (_, i) => {
  return { id: i, a: "x", b: "y", c: "z" };
});

bench("bigintsAsText (row with bigint)", () => {
  for (const row of rowsWithBigint) {
    bigintsAsText(row);
  }
});

bench("bigintsAsText (row without bigint)", () => {
  for (const row of rowsNoBigint) {
    bigintsAsText(row);
  }
});

// ─── JSON validation: current lazy path ─────────────────────────────────────
const jsonDefinition: JsonDefinition = {
  root: {
    kind: "object",
    fields: {
      id: { optional: false, shape: { kind: "primitive", name: "number" } },
      name: { optional: false, shape: { kind: "primitive", name: "string" } },
      tags: { optional: false, shape: { kind: "array", element: { kind: "primitive", name: "string" } } },
    },
  },
  definitions: {},
};
const jsonValues = Array.from({ length: N }, (_, i) => {
  return { id: i, name: "n" + i, tags: ["a", "b", "c"] };
});

bench("encodeJson validation", () => {
  for (const value of jsonValues) {
    encodeJson(jsonDefinition, value, false, "meta");
  }
});
