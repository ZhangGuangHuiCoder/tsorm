---
description: 读取记录，使用过滤条件、投影、关系加载、排序、分页和列表总数。
---

# 查询

## 读取记录

| 方法                | 无结果时       | 说明                      |
| ------------------- | -------------- | ------------------------- |
| `findMany`          | 返回 `[]`      | 读取多条记录              |
| `findFirst`         | 返回 `null`    | 读取第一条匹配记录        |
| `findFirstOrThrow`  | 报 `NOT_FOUND` | 同上，返回类型不含 `null` |
| `findUnique`        | 返回 `null`    | 按唯一键读取              |
| `findUniqueOrThrow` | 报 `NOT_FOUND` | 同上，返回类型不含 `null` |
| `findManyAndCount`  | `data` 为 `[]` | 同时返回列表和总数        |
| `count`             | 返回 `0`       | 统计匹配记录数            |
| `exists`            | 返回 `false`   | 判断是否存在匹配记录      |

```ts
const posts = await db.post.findMany({
  where: { published: true },
  orderBy: { id: "desc" },
  take: 20,
});

const user = await db.user.findUnique({ where: { email: "alice@example.com" } });
const total = await db.post.count({ where: { published: true } });
```

- `findUnique` 的 `where` 必须是完整唯一键：完整主键（含 `@@id` 的全部字段）、`@unique` 字段，或 `@@unique` 的全部字段。

## 活动行

- 查询与写操作返回的记录直接在原型上携带操作方法：`update`、`delete`、`forceDelete`、`restore`、`refresh`，以及与关系同名的关系读取方法
- 方法全部按记录的主键定位（含 `@@id` 复合主键），软删语义与对应的模型方法一致
- `update(data)` 按主键更新并返回重读的整条记录；`refresh()` 重读并在原对象上覆盖自有字段，返回 `void`——`refresh()` 以最新标量行就地覆盖，原先经 `include` 加载的关系字段与 `_count` 会被移除，需要时请重新查询
- `include` 加载的嵌套记录同样携带，方法按其所属模型的主键定位

```ts
const user = await db.user.findFirst({ where: { email: "alice@example.com" } });
await user.update({ name: "Alice" }); // 返回重读的整条记录
await user.delete(); // 软删模型上为软删除

const post = await db.post.findFirst({ include: { author: true } });
await post.author.update({ name: "Bob" });

// 关系读取：按当前行主键按需读取关系数据
await user.posts(); // Post[]，返回行同样是活动行
await user.posts({ where: { published: true }, take: 5, select: { title: true } });
const latest = await db.post.findFirst({ where: { id: 1 } });
await (await latest.author()).posts(); // 可链式调用
```

- 关系读取复用 `include` 路径：接受 `include` 子选项（多关系支持 `where` / `orderBy` / `skip` / `take` / `select` / `include` / `omit` / `deleted`，单关系仅投影选项），返回活动行，软删可见性与 `include` 一致。关系已通过 `include` 加载时，自有数据字段遮蔽同名读取方法且不产生额外查询；一次加载多个关系继续使用 `include`。关系读取只用于读，不提供关系写入
- 方法从 `this` 读取记录字段，但自身位于原型上：相等比较、`JSON.stringify`、展开与 `Object.keys` 都只见数据字段
- 投影未包含主键时方法照常可用：底层查询本就会取回主键列（编译器既有行为，不改动 SQL 编译层），物化投影行时再把已取回的主键值以不可枚举的自有属性回挂到记录上，类型层与上述工具均不可见
- `distinct` 查询跳过回挂——投影缺少主键的记录在调用方法时抛 `RECORD_NO_PRIMARY_KEY`（唯一的回退路径）
- 方法捕获产生该记录的客户端：事务内产生的行在事务结束后调用抛 `TRANSACTION_CLOSED`；事务外的行在事务内调用会自动加入该事务
- 默认开启；在 `createClient` 中传入 `records: false` 可关闭行方法（运行时与类型层均不携带），也不再回挂影子主键：

```ts
const plainDb = createClient({ connection: "mysql://root@127.0.0.1:3306/demo", records: false });
```

- **类型层移除需传字面量 `records: false`。** 要在类型层去掉行方法，必须传入字面量 `records: false`（或 `as const`）。若传入运行时求值的 `boolean` 变量（如 `const flag: boolean = ...` 或参数透传 `{ records: flag }`），静态类型仍会保留方法，而运行时按实际值关闭——这是 TypeScript 的静态限制。建议始终使用字面量
- **同名字段会遮蔽方法。** 模型若存在名为 `update`、`delete`、`forceDelete`、`restore` 或 `refresh` 的字段，该字段作为自有属性优先于原型方法。schema 解析器**不会**为此拒绝这些名字（避免破坏既有 schema）；依赖行方法时请在模型上避开这五个保留名
- **TypeScript 测试的破坏性变更（breaking note）：** `expect(row).toEqual({ ... })` 传入行对象字面量时在类型层不再通过编译，因为字面量缺少方法成员。运行时比较仍然忽略原型方法，因此可比较纯数据形状（在类型层 `Omit` 掉五个方法名，或使用一个返回数据字段的小助手），或使用非对称匹配器：

```ts
// 从类型中去掉五个方法名（运行时它们位于原型上）：
type Data = Omit<typeof row, "update" | "delete" | "forceDelete" | "restore" | "refresh">;
expect(row as Data).toEqual({ id: 1, email: "alice@example.com", name: "Alice" });
// 不声明数据类型时，也可以只匹配部分字段：
expect(row).toEqual(expect.objectContaining({ email: "alice@example.com" }));
```

- **`refresh()` 后影子主键仍保持不可枚举。** 投影未包含主键的行执行 `refresh()` 后会补齐其余字段，但主键仍保持不可枚举——`Object.keys`、展开与 `JSON.stringify` 依然不含它，这是影子键的设计语义而非缺陷

## 过滤条件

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

| 运算符                               | 适用类型                                                    | 说明                 |
| ------------------------------------ | ----------------------------------------------------------- | -------------------- |
| `equals`                             | 除 JSON 外的全部类型                                        | 等于，也可以直接写值 |
| `not`                                | 除 JSON 外的全部类型                                        | 不等于，或否定子条件 |
| `in`、`notIn`                        | 除 JSON 外的全部类型                                        | 在或不在列表中       |
| `gt`、`gte`、`lt`、`lte`             | `string`、`text`、字符串枚举、数值、`datetime`、`timestamp` | 大小比较             |
| `contains`、`startsWith`、`endsWith` | `string`、`text`、字符串枚举                                | 字符串匹配           |

- 条件之间可以用 `AND`、`OR`、`NOT` 组合，嵌套深度最多 12 层。

### 空值与空集合

| 写法            | 行为                               |
| --------------- | ---------------------------------- |
| `field: null`   | 匹配 `NULL`，不可空字段会报错      |
| `field: 'x'`    | `NULL` 不匹配                      |
| `{ not: 'x' }`  | 匹配不等于 `x` 的值，也匹配 `NULL` |
| `{ in: [] }`    | 不匹配任何记录                     |
| `{ notIn: [] }` | 匹配全部记录                       |
| `AND: []`       | 恒为真                             |
| `OR: []`        | 恒为假                             |

- `contains`、`startsWith` 和 `endsWith` 通过 `LIKE` 实现并自动转义字面量
- 大小写是否敏感取决于数据库和排序规则，详见[仍然存在的差异](../databases/overview.md#仍然存在的差异)。
- 字符串条件加 `mode: 'insensitive'` 后不区分大小写
- 模式匹配在 PostgreSQL 上用 `ILIKE`，MySQL / MariaDB 用 `LOWER()`。

### JSON 字段

- JSON 字段按路径过滤，路径由对象键和数组下标组成：

```ts
await db.account.findMany({
  where: { preferences: { path: ["theme"], equals: "dark" } },
});
await db.account.findMany({
  where: { preferences: { path: ["languages", 0], string_starts_with: "a" } },
});
```

| 运算符                                                      | 说明                                                             |
| ----------------------------------------------------------- | ---------------------------------------------------------------- |
| `equals`、`not`                                             | 等于或不等于字符串、数字、布尔值或 JSON `null`，类型不同视为不等 |
| `gt`、`gte`、`lt`、`lte`                                    | 数字比较，非数字值不匹配                                         |
| `string_contains`、`string_starts_with`、`string_ends_with` | 字符串匹配，非字符串值不匹配                                     |

- 排序、去重和分组使用普通标量字段。

## 关系过滤

| 运算符        | 适用关系 | 说明                          |
| ------------- | -------- | ----------------------------- |
| `some`        | 多条     | 至少一条匹配                  |
| `none`        | 多条     | 没有匹配                      |
| `every`       | 多条     | 全部匹配                      |
| `is`、`isNot` | 单条     | 目标匹配或不匹配，可传 `null` |

```ts
await db.user.findMany({
  where: { posts: { some: { published: true } } },
});

await db.user.findMany({
  where: { profile: { is: null } },
});
```

## 投影

- `select` 指定返回字段，`include` 附加关系，`omit` 排除字段
- 返回类型随之推导。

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

- 投影使用 `select`，或 `include` 配合 `omit`；`omit` 也可用于嵌套查询，投影最多嵌套 8 层。被排除的外键仍会在内部加载，用于解析关系。
- 通过 `$extend({ omit })` 配置的字段默认排除，用查询中的 `select` 或 `omit: { 字段: false }` 取回，见[扩展](./extensions.md)。

## 关系加载

- 多条关系可以设置 `where`、`orderBy`、`skip` 和 `take`，分页按每个父记录独立计算：

```ts
await db.user.findMany({
  include: {
    posts: { where: { published: true }, orderBy: { views: "desc" }, take: 3 },
  },
});
```

- 单条关系只能设置 `select`、`include`、`omit` 和 `deleted`。

## 关系计数

- 在 `select` 或 `include` 中使用 `_count`，不加载子记录，没有匹配时为 `0`。

```ts
const users = await db.user.findMany({
  select: {
    email: true,
    _count: { select: { posts: { where: { published: true } } } },
  },
});
```

- `_count: true` 统计该模型的全部多条关系。

## 排序

```ts
await db.post.findMany({
  orderBy: [{ views: "desc" }, { id: "asc" }],
});
```

- 排序字段不含主键时，ORM 自动追加主键升序，保证结果稳定。
- 默认把 `NULL` 当作最小值（升序最前、降序最后），三种数据库行为一致；用 `{ sort, nulls }`（`first` 或 `last`）显式指定位置，游标分页和负数 `take` 遵循同样的位置：

```ts
await db.user.findMany({ orderBy: { name: { sort: "desc", nulls: "last" } } });
```

- 按关系排序时，单条关系写目标模型的字段，多条关系按数量排序：

```ts
await db.post.findMany({ orderBy: { author: { email: "asc" } } });
await db.user.findMany({ orderBy: { posts: { _count: "desc" } } });
```

- 关系排序通过关联子查询实现，已软删除的目标不参与，且不能与 `cursor` 组合使用。

## 分页

- `skip` 必须是非负整数。
- 顶层查询的 `take` 可以为负数：按 `orderBy` 取最后若干条，结果仍按 `orderBy` 排列：

```ts
await db.post.findMany({ orderBy: { id: "asc" }, take: -10 });
```

- 关系查询中的 `take` 必须是非负整数。
- 使用 `distinct` 时，`take` 不能取负数。

### 游标分页

```ts
await db.post.findMany({
  cursor: { id: 10 },
  skip: 1,
  take: 20,
  orderBy: [{ views: "desc" }, { id: "asc" }],
});
```

- 结果包含游标记录本身（用 `skip: 1` 跳过
- 游标不存在时返回空数组）。
- 负数 `take` 从游标向前翻页，适合“上一页”：

```ts
await db.post.findMany({
  cursor: { id: 10 },
  skip: 1,
  take: -20,
  orderBy: [{ views: "desc" }, { id: "asc" }],
});
```

## 去重

- `distinct` 按 `orderBy`（通过窗口函数）取每组第一条记录，再分页：

```ts
await db.post.findMany({
  distinct: ["authorId"],
  orderBy: { views: "desc" },
});
```

## 列表和总数

```ts
const { data, total } = await db.account.findManyAndCount({
  where: { email: { contains: "@example.com" } },
  include: { entries: true },
  orderBy: { id: "desc" },
  skip: 0,
  take: 20,
});
```

- `total` 应用相同的 `where`、软删除可见性和 `distinct`
- `cursor`、`skip`、`take` 和投影不影响它。
- 单独调用时开启 `repeatable read` 只读快照事务，在已有事务中则复用，但隔离级别为 `read committed` 时会报 `TRANSACTION_ISOLATION`，因为无法保证两次读取一致。
- 详见[事务](./transactions.md#隔离级别)。

## 存在性

```ts
if (await db.user.exists({ where: { email: "alice@example.com" } })) {
  // ...
}
```

- 等价于用 `LIMIT 1` 只取主键地取一行，不做全表 count
- 省略 `where` 时判断表是否非空
- `deleted` 的软删除可见性与 `findMany` 完全一致
- 未命中返回 `false`；查询异常按常规错误通道上抛

## 下一步

- [聚合与分组](./aggregations.md)
- [新增](./create.md)、[更新](./update.md)、[删除](./delete.md)
