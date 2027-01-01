---
description: Compute statistics with aggregate and groupBy.
---

# Aggregations

- `aggregate` computes statistics over a set of records, and `groupBy` first groups records by fields and then computes per group.

## aggregate

```ts
const totals = await db.post.aggregate({
  where: { published: true },
  _count: true,
  _sum: { views: true },
  _avg: { views: true },
  _min: { views: true },
  _max: { views: true },
});
```

| Aggregation    | Applicable fields                                           | Empty dataset |
| -------------- | ----------------------------------------------------------- | ------------- |
| `_count`       | Total records or non-null values of a non-JSON field        | `0`           |
| `_sum`, `_avg` | Numeric fields                                              | `null`        |
| `_min`, `_max` | Any field except JSON; `boolean` compares as `false < true` | `null`        |

- `orderBy`, `skip`, and `take` apply to the input records before aggregation.
- At least one aggregation must be selected.

## Single-value Aggregates

```ts
const total = await db.post.sum("views", { where: { published: true } });
```

- `sum`, `avg`, `min`, and `max` take a numeric field and return the single value of the matching `aggregate` operation; `db.post.sum("views")` equals unwrapping `aggregate({ _sum: { views: true } })`
- For non-numeric fields such as dates, strings, or booleans, use `aggregate({ _min: { field: true } })` or `aggregate({ _max: { field: true } })` instead — these shortcuts accept numeric fields only
- An empty dataset returns `null`, not `0`
- Result types follow the same rules as the table above: decimal and bigint fields return strings, and `avg` returns a string for both
- `where` and `deleted` accept the same filters as `aggregate`
- Counting non-null values stays with `count({ where })` or `aggregate({ _count })`; there is no `count(field)` variant

## Numeric Result Types

| Field type      | `_sum`           | `_avg`           |
| --------------- | ---------------- | ---------------- |
| `int`, `number` | `number \| null` | `number \| null` |
| `bigint`        | `string \| null` | `string \| null` |
| `decimal`       | `string \| null` | `string \| null` |

- String results avoid converting bigint and decimal aggregates to JavaScript numbers.
- Decimal `having` thresholds accept strings or finite numbers and are not limited by the source column's precision/scale.

## groupBy

```ts
const groups = await db.post.groupBy({
  by: ["published"],
  _count: { _all: true },
  _sum: { views: true },
  having: { views: { _sum: { gt: 10 } } },
  orderBy: { _sum: { views: "desc" } },
  take: 10,
});
```

- `by` contains at least one non-JSON scalar field and must not repeat a field; a database unique constraint is not required.
- Plain fields used in `having` and `orderBy` must appear in `by`; aggregate expressions may use ungrouped fields.
- `orderBy` is required whenever `skip` or `take` is used.
- `having` nests at most 12 levels deep.

## Next Steps

- [Queries](./queries.md): filters and projections applied before aggregation
- [Type Mapping](../databases/overview.md#type-mapping): the physical type behind each numeric result
