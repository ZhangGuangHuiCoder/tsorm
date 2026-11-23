/** Diagnostic: why columns with datetime are slow. Data setup is outside the timer; only pure decode cost is measured. */
import { parseSchema, type Table, type Column } from "../../src/schema/index.js";
import { decode, storedInstant } from "../../src/shared/index.js";

const base = parseSchema("model Row {\n id: int @id @auto\n payload: string\n createdAt: datetime\n}").tables.Row;
const withDate: Table = base;
const noDate: Table = { ...base, columns: Object.fromEntries(Object.entries(base.columns).filter(([k]) => k !== "createdAt")) };
const withTs: Table = {
  ...base,
  columns: { ...base.columns, createdAt: { ...base.columns.createdAt, dateStorage: "timestamp" } as Column },
};

const N = 1_000_000;
// Number of repetitions can be given as the first CLI arg (useful for median over several runs); default is a single pass.
const argRuns = Number(process.argv[2]);
const RUNS = Number.isSafeInteger(argRuns) && argRuns > 0 ? argRuns : 1;

const ISO = new Date(Date.UTC(2024, 0, 1)).toISOString();
const MS = Date.UTC(2024, 0, 1);

// Build the rows up front — entirely outside the timed region
const rowsISO = Array.from({ length: N }, () => ({ id: 1, payload: "x".repeat(40), createdAt: ISO }));
const rowsNull = Array.from({ length: N }, () => ({ id: 1, payload: "x".repeat(40), createdAt: null }));
const rowsDate = Array.from({ length: N }, () => ({ id: 1, payload: "x".repeat(40), createdAt: new Date(MS) }));
const rowsMs = Array.from({ length: N }, () => ({ id: 1, payload: "x".repeat(40), createdAt: MS }));

let sink: any;
/** Row decode warm-up only touches values; we must not invoke fn here — repeated decode would allocate result objects over and over. */
function bench(name: string, rows: any[], fn: (current: any[]) => void): void {
  for (let i = 0; i < 3; i++) {
    for (const row of rows) {
      sink = row.createdAt;
    }
  }
  let ms = 0;
  for (let run = 0; run < RUNS; run++) {
    // Each run works on a fresh copy so input shape stays consistent across runs.
    const current = rows.map((row) => {
      return { ...row };
    });
    const start = performance.now();
    fn(current);
    ms += performance.now() - start;
  }
  ms /= RUNS;
  // ns/row = ms × 1e6 / sample count; keep one decimal to avoid showing fake zeros.
  console.log(name.padEnd(42), ms.toFixed(1).padStart(8) + " ms", " ", ((ms * 1e6) / N).toFixed(1).padStart(6) + " ns/行");
}
/** Pure-function microbenchmarks can safely warm up — storedInstant does not mutate its input. */
function microBench(name: string, fn: () => void): void {
  for (let i = 0; i < 3; i++) {
    fn();
  }
  let ms = 0;
  for (let run = 0; run < RUNS; run++) {
    const start = performance.now();
    fn();
    ms += performance.now() - start;
  }
  ms /= RUNS;
  console.log(name.padEnd(42), ms.toFixed(1).padStart(8) + " ms", " ", ((ms * 1e6) / N).toFixed(1).padStart(6) + " ns/行");
}

bench("decode — no datetime column", rowsISO, (current) => {
  for (const row of current) {
    sink = decode(noDate, row, "inlineDates");
  }
});
bench("decode — datetime is NULL", rowsNull, (current) => {
  for (const row of current) {
    sink = decode(withDate, row, "inlineDates");
  }
});
bench("decode — ISO string (SQLite default)", rowsISO, (current) => {
  for (const row of current) {
    sink = decode(withDate, row, "inlineDates");
  }
});
bench("decode — integer milliseconds (dateStorage=timestamp)", rowsMs, (current) => {
  for (const row of current) {
    sink = decode(withTs, row, "inlineDates");
  }
});
bench("decode — value is already a Date object", rowsDate, (current) => {
  for (const row of current) {
    sink = decode(withDate, row, "inlineDates");
  }
});

microBench("storedInstant — fast path", () => {
  for (let i = 0; i < N; i++) {
    sink = storedInstant(ISO);
  }
});

void sink;
