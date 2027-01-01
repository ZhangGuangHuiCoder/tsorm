---
description: Read records with filters, projections, relation loading, ordering, pagination, and list totals.
---

# Queries

## Reading Records

| Method              | On no match        | Description                            |
| ------------------- | ------------------ | -------------------------------------- |
| `findMany`          | Returns `[]`       | Read multiple records                  |
| `findFirst`         | Returns `null`     | Read the first matching record         |
| `findFirstOrThrow`  | Raises `NOT_FOUND` | Same, return type excludes `null`      |
| `findUnique`        | Returns `null`     | Read by a unique key                   |
| `findUniqueOrThrow` | Raises `NOT_FOUND` | Same, return type excludes `null`      |
| `findManyAndCount`  | `data` is `[]`     | Return the list and the total together |
| `count`             | Returns `0`        | Count matching records                 |
| `exists`            | Returns `false`    | Check whether any record matches       |

```ts
const posts = await db.post.findMany({
  where: { published: true },
  orderBy: { id: "desc" },
  take: 20,
});

const user = await db.user.findUnique({ where: { email: "alice@example.com" } });
const total = await db.post.count({ where: { published: true } });
```

- `findUnique` needs a complete unique key: the full primary key (all `@@id` fields), an `@unique` field, or all fields of an `@@unique`.

## Active Rows

- Returned records carry operation methods on their prototype: `update`, `delete`, `forceDelete`, `restore`, `refresh`, and one reader per relation (named after the relation)
- All of them locate the record by its primary key (composite `@@id` keys included); the soft-delete semantics match the corresponding model method
- `update(data)` writes by primary key and returns the re-read record; `refresh()` re-reads it and overwrites the record's own fields in place, returning `void` — `refresh()` overwrites with the latest scalar row, so relation fields loaded via `include` and `_count` are removed; re-query if you need them
- Nested records from `include` carry them too, located by their own model's key

```ts
const user = await db.user.findFirst({ where: { email: "alice@example.com" } });
await user.update({ name: "Alice" }); // returns the re-read record
await user.delete(); // soft-deletes on soft-delete models

const post = await db.post.findFirst({ include: { author: true } });
await post.author.update({ name: "Bob" });

// Relation readers: read a relation on demand, located by the current row's primary key
await user.posts(); // Post[], each row is itself active
await user.posts({ where: { published: true }, take: 5, select: { title: true } });
const latest = await db.post.findFirst({ where: { id: 1 } });
await (await latest.author()).posts(); // readers chain
```

- Relation readers reuse the `include` path: they accept `include` sub-options (`where`, `orderBy`, `skip`, `take`, `select`, `include`, `omit`, `deleted` for to-many; projection options only for to-one), return active rows, and follow the same soft-delete visibility. Once a relation is loaded via `include`, its own data field shadows the same-named reader with no extra query; use `include` to load several relations at once. Readers never write relations
- Methods read the record's fields from `this` but live on the prototype: equality checks, `JSON.stringify`, spreads, and `Object.keys` stay data-only
- A projection that leaves out the primary key still works: the underlying query already fetches the primary key columns (no SQL compiler change), and materialization reattaches the fetched values onto the row as non-enumerable own properties, invisible to the type and to the tools above
- `distinct` queries skip the reattachment — a record whose projection lacks the primary key raises `RECORD_NO_PRIMARY_KEY` when a method is called (its only fallback path)
- Methods capture the client that produced the record: one born inside `$transaction` raises `TRANSACTION_CLOSED` when called after it ends, and an outer record called inside a transaction joins it automatically
- On by default; pass `records: false` to `createClient` to leave the methods off the runtime and the types, with no shadow primary keys attached:

```ts
const plainDb = createClient({ connection: "mysql://root@127.0.0.1:3306/demo", records: false });
```

- **Literal `records: false` for type-level removal.** Removing the row methods from the static types requires passing the literal `records: false` (or `as const`). If you pass a runtime-evaluated `boolean` variable (such as `const flag: boolean = ...` or parameter pass-through `{ records: flag }`), the static types still keep the methods while runtime turns them off according to the value — a TypeScript static-typing limitation. Prefer a literal
- **Same-name fields shadow the methods.** A model field named `update`, `delete`, `forceDelete`, `restore`, or `refresh` is an own property and wins over the prototype method. The parser does not reject such names (to keep existing schemas working); avoid them on models if you rely on row methods
- **Breaking note for TypeScript tests:** `expect(row).toEqual({ ... })` with a row-object literal no longer type-checks, because the literal is missing the methods. Runtime comparison still ignores prototype methods, so either compare the plain data shape (a type-level `Omit` of the method names, or a small helper that returns the data fields) or use an asymmetric matcher:

```ts
// Drop the method names from the type (they are prototype properties at runtime):
type Data = Omit<typeof row, "update" | "delete" | "forceDelete" | "restore" | "refresh">;
expect(row as Data).toEqual({ id: 1, email: "alice@example.com", name: "Alice" });
// Or match a subset of fields without naming the data type:
expect(row).toEqual(expect.objectContaining({ email: "alice@example.com" }));
```

- **Shadow keys stay non-enumerable after `refresh()`.** When a projection lacked the primary key, refreshing expands the row with the remaining fields but keeps the primary key non-enumerable — `Object.keys`, spreads, and `JSON.stringify` still leave it out, by design

## Filters

```ts
await db.post.findMany({
  where: {
    title: { startsWith: "Hello" },
    views: { gte: 10 },
    body: null,
    OR: [{ published: true }, { authorId: { in: [1, 2] } }],
  },
});
```

| Operator                             | Applicable types                                                 | Description                            |
| ------------------------------------ | ---------------------------------------------------------------- | -------------------------------------- |
| `equals`                             | All except JSON                                                  | Equality, or a bare value              |
| `not`                                | All except JSON                                                  | Inequality, or negates a sub-condition |
| `in`, `notIn`                        | All except JSON                                                  | In or not in a list                    |
| `gt`, `gte`, `lt`, `lte`             | `string`, `text`, string enums, numeric, `datetime`, `timestamp` | Comparison                             |
| `contains`, `startsWith`, `endsWith` | `string`, `text`, string enums                                   | String matching                        |

- Conditions combine with `AND`, `OR`, and `NOT`, nested at most 12 levels.

### Null and Empty Collections

| Form            | Behavior                                                 |
| --------------- | -------------------------------------------------------- |
| `field: null`   | Matches `NULL`; raises an error on a non-nullable field  |
| `field: 'x'`    | `NULL` does not match                                    |
| `{ not: 'x' }`  | Matches values not equal to `x`, and also matches `NULL` |
| `{ in: [] }`    | Matches no record                                        |
| `{ notIn: [] }` | Matches every record                                     |
| `AND: []`       | Always true                                              |
| `OR: []`        | Always false                                             |

- `contains`, `startsWith`, and `endsWith` use `LIKE` with automatic escaping
- Case sensitivity depends on the database and collation (see [Remaining Differences](../databases/overview.md#remaining-differences)).
- `mode: 'insensitive'` makes a string condition case-insensitive
- PostgreSQL uses `ILIKE` for patterns, MySQL / MariaDB `LOWER()`.

### JSON Fields

- JSON fields are filtered by path, where the path consists of object keys and array indices:

```ts
await db.account.findMany({
  where: { preferences: { path: ["theme"], equals: "dark" } },
});
await db.account.findMany({
  where: { preferences: { path: ["languages", 0], string_starts_with: "a" } },
});
```

| Operator                                                    | Description                                                                                       |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `equals`, `not`                                             | Equal or not equal to a string, number, boolean, or JSON `null`; differing types count as unequal |
| `gt`, `gte`, `lt`, `lte`                                    | Numeric comparison; non-numeric values never match                                                |
| `string_contains`, `string_starts_with`, `string_ends_with` | String matching; non-string values never match                                                    |

- Use ordinary scalar fields for ordering, deduplication, and grouping.

## Relation Filters

| Operator      | Applicable relation | Description                              |
| ------------- | ------------------- | ---------------------------------------- |
| `some`        | To-many             | At least one matches                     |
| `none`        | To-many             | None matches                             |
| `every`       | To-many             | All match                                |
| `is`, `isNot` | To-one              | The target matches or not; may be `null` |

```ts
await db.user.findMany({
  where: { posts: { some: { published: true } } },
});

await db.user.findMany({
  where: { profile: { is: null } },
});
```

## Projections

- `select` chooses returned fields, `include` attaches relations, `omit` removes fields
- Return types are inferred accordingly.

```ts
const users = await db.user.findMany({
  select: {
    email: true,
    posts: { take: 3, orderBy: { id: "desc" }, select: { title: true } },
  },
});

const posts = await db.post.findMany({
  include: { author: { select: { email: true } } },
  omit: { authorId: true },
});
```

- Use `select`, or `include` with `omit`; `omit` also works in nested queries, and projections nest at most 8 levels. An omitted foreign key is still loaded internally to resolve relations.
- Fields omitted via `$extend({ omit })` are excluded by default; bring them back with query-level `select` or `omit: { field: false }`, see [Extensions](./extensions.md).

## Relation Loading

- To-many relations accept `where`, `orderBy`, `skip`, and `take`, with pagination computed per parent record:

```ts
await db.user.findMany({
  include: {
    posts: { where: { published: true }, orderBy: { views: "desc" }, take: 3 },
  },
});
```

- To-one relations only accept `select`, `include`, `omit`, and `deleted`.

## Relation Counts

- `_count` in `select` or `include` counts without loading child records
- No match gives `0`.

```ts
const users = await db.user.findMany({
  select: {
    email: true,
    _count: { select: { posts: { where: { published: true } } } },
  },
});
```

- `_count: true` counts all to-many relations of the model.

## Ordering

```ts
await db.post.findMany({
  orderBy: [{ views: "desc" }, { id: "asc" }],
});
```

- Without the primary key in the ordering fields, the ORM appends an ascending primary key for stable results.
- `NULL` sorts as the smallest value by default (first ascending, last descending) on all three databases; use `{ sort, nulls }` (`first` or `last`) to place it explicitly — cursor pagination and negative `take` honor it:

```ts
await db.user.findMany({ orderBy: { name: { sort: "desc", nulls: "last" } } });
```

- When ordering by a relation, a to-one relation uses target-model fields, a to-many relation orders by count:

```ts
await db.post.findMany({ orderBy: { author: { email: "asc" } } });
await db.user.findMany({ orderBy: { posts: { _count: "desc" } } });
```

- Relation ordering runs through correlated subqueries, excludes soft-deleted targets, and cannot be combined with `cursor`.

## Pagination

- `skip` must be a non-negative integer.
- A top-level `take` may be negative: the last N records by `orderBy`, still returned in `orderBy` order:

```ts
await db.post.findMany({ orderBy: { id: "asc" }, take: -10 });
```

- `take` in a relation query must be a non-negative integer.
- A negative `take` cannot be combined with `distinct`.

### Cursor Pagination

```ts
await db.post.findMany({
  cursor: { id: 10 },
  skip: 1,
  take: 20,
  orderBy: [{ views: "desc" }, { id: "asc" }],
});
```

- The result includes the cursor record itself (`skip: 1` to pass it
- A missing cursor returns an empty array).
- A negative `take` pages backwards from the cursor ("previous page"):

```ts
await db.post.findMany({
  cursor: { id: 10 },
  skip: 1,
  take: -20,
  orderBy: [{ views: "desc" }, { id: "asc" }],
});
```

## Deduplication

- `distinct` picks the first record per group by `orderBy` (via window functions), then paginates:

```ts
await db.post.findMany({
  distinct: ["authorId"],
  orderBy: { views: "desc" },
});
```

## List and Total

```ts
const { data, total } = await db.account.findManyAndCount({
  where: { email: { contains: "@example.com" } },
  include: { entries: true },
  orderBy: { id: "desc" },
  skip: 0,
  take: 20,
});
```

- `total` applies the same `where`, soft-delete visibility, and `distinct`
- `cursor`, `skip`, `take`, and projections do not affect it.
- Standalone calls open a `repeatable read` read-only snapshot transaction and reuse an existing one, but raise `TRANSACTION_ISOLATION` at `read committed`, since the two reads could diverge.
- See [Transactions](./transactions.md#isolation-levels).

## Existence

```ts
if (await db.user.exists({ where: { email: "alice@example.com" } })) {
  // ...
}
```

- Equivalent to fetching one row with `LIMIT 1` and a primary-key projection; no full-table count runs
- Without `where` it checks that the table is not empty
- `deleted` follows the same soft-delete visibility as `findMany`
- No match returns `false`; query errors surface through the regular error channel

## Next Steps

- [Aggregations](./aggregations.md)
- [Create](./create.md), [Update](./update.md), and [Delete](./delete.md)
