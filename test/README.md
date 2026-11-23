# Test conventions

## Layout

- `unit/`: no database connections, no subprocess spawned.
- `integration/`: at least one real database (including SQLite in-memory or temp file); use `eachDatabase` to cover the target matrix.
- `system/`: cross-process CLI invocation.
- `types/`: compile-time type fixtures, checked by `tsc -p tsconfig.types.json`; `unit/types.test.ts` inspects hover text.
- `bench/`: manual micro-benchmarks, not included in `bun test`; run directly with `bun test/bench/bench.ts`.
- `extensions/test/`: VS Code extension language logic, runs alongside `bun test`.

New cases belong in the directory matching the highest-level boundary they actually touch; single-domain regressions go into the domain file, cross-module regressions into `regression`.

## Running

- `bun test`: runs unit / integration / system; SQLite always executes, other databases auto-join when reachable.
- `TEST_DATABASES=sqlite,postgres bun test ...`: explicit target whitelist; listed DBs that fail to connect cause the test run to fail instead of being skipped.
- `bun run test`: starts `examples/compose.yaml` databases first, then runs the full suite; prints container logs on failure.
- `fixtures/client.ts` is generated from `fixtures/schema.orm` via `bun run build` — do not edit by hand.

## Writing cases

- Integration cases use `eachDatabase` or an explicit `sandbox` to cover all declared targets; dialect-specific branches switch on `ctx.target` with a comment explaining why.
- Asserting decimal strings: distinguish column values from aggregates; integer sums from aggregates need zero-padding by scale during decoding.
- Boundary and error cases land in the closest existing `*-boundaries.test.ts` or domain file; do not create a new file for one scenario.
- Regression cases pin only confirmed defects — do not codify undefined implementation details.
