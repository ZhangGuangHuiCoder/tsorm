# 设计文档：SQL 快捷查询补充（最小集合）

- 状态：待评审（v4，分页拆分为 `paginate`（offset）与 `paginateCursor`（游标）两个独立方法）
- 日期：2027-01-01
- 范围：`src/core/client-types.ts`（类型）、`src/core/client.ts`（实现）、`src/core/analytics.ts`（聚合复用）、client-api 文档与测试

## 修订记录

- v4.1（2027-01-01）：核实 `findMany` 游标的现有实现（`src/core/engine.ts:92-136`）后修正 §4.4：撤掉「强制 orderBy 且排序键含唯一字段」的约束（引擎已自动追加内部主键做 tie-break，无 orderBy 也按主键序正确翻页）；修正「游标行被删」的实际行为为返回空数组（原描述「从排序位置继续」与实现不符）；明确 `paginateCursor` 为 `findMany` 游标能力之上的三件套薄封装。
- v4（2027-01-01）：评审裁决，放弃 v3 的判别联合单方法方案，拆分为 `paginate`（offset）与 `paginateCursor`（游标）两个独立方法（§4.3 / §4.4），D3 重写；§7 同步撤销「独立 paginateCursor」的否决项。
- v3.1（2027-01-01）：修正 §4.3 示例为判别收窄写法；D3 补充「收窄摩擦」为已知代价，并记录条件返回类型被否决的具体原因。
- v3（2027-01-01）：`paginate` 支持游标翻页，新增决策 D3。
- v2（2027-01-01）：确认最小集合为 `exists` + 单值聚合 + `paginate` 三项；补充「为何独立新增方法而非重载 `findManyAndCount`」的决策记录（§3）。
- v1（2027-01-01）：初稿。

## 1. 背景与目标

- 现有 client 查询 API：`findMany / findManyAndCount / findFirst(+OrThrow) / findUnique(+OrThrow) / count / aggregate / groupBy`；对照 Prisma、Drizzle、Eloquent 常用面存在三类高频缺口（见下）。

1. 判断记录是否存在，目前只能 `count(...) > 0`，多扫全量；
2. 取单个聚合值，目前 `aggregate({ _sum: { x: true } })` 后还要嵌套解包；
3. 分页查询，目前手算 `skip = (page - 1) * pageSize`，且深偏移（`skip` 很大时）性能差、翻页期间数据变动会导致窗口重叠或丢失，没有游标翻页。

- **目标**：以现有 `findMany / count / aggregate` 为基础做薄封装，不改动 SQL 编译层与适配器，补齐快捷方法：`exists`、单值聚合、`paginate`（offset 分页）、`paginateCursor`（游标分页）。
- **非目标**：不新增动态方法族、不做 API 面无收益膨胀（见 §7）。

## 2. 方案总览

| 方法                                  | 等价现状写法                                  | 语义                                                 |
| ------------------------------------- | --------------------------------------------- | ---------------------------------------------------- |
| `exists(args?)`                       | `count(args) > 0`                             | `WHERE ... LIMIT 1`，返回 `boolean`                  |
| `sum / min / max / avg(field, args?)` | `aggregate({ _sum: { field: true } })` 后解包 | 返回单值                                             |
| `paginate(args)`                      | `findManyAndCount` + 手算 skip                | 返回 `{ items, total, page, pageSize }`              |
| `paginateCursor(args)`                | `findMany({ cursor, skip: 1, take })`         | 返回 `{ items, pageSize, nextCursor }`，不执行 count |

- 四者均为 `findModelDelegate<S, K>` 上的新增成员，风格与现有方法一致（泛型 `<S, K>`、可选 args、复用 `DeletedMode` 软删除语义）。

## 3. 设计决策

### D1：范围锁定

- 本期范围：`exists`、单值聚合、offset 分页、游标分页均可在 `findMany / count / aggregate` 之上薄封装实现，不动 SQL 编译层。
- 不进本期：`firstOrCreate / chunk / findManyByIds / latest / pluck`（见 §7）。

### D2：分页采用独立方法，不重载 `findManyAndCount`

- **裁决**：不通过重载让 `findManyAndCount` 兼容 `page / pageSize` 参数。

1. **参数形态冲突**：`FindArgs` 已有可选的 `skip / take`。重载后两套分页坐标共存于一个方法，`{ skip: 50, page: 2 }` 同时出现时必须定义优先级或报错规则——这是隐式的语义负担；独立方法没有冲突面。
2. **类型层代价**：现有签名带三个 `const` 泛型与投影推导（`Result<S, K, P, I, O>` 已是项目中最复杂的类型）。重载需引入条件类型按 `args extends { page?: number }` 分派返回值，推断变脆、报错不可读、测试矩阵翻倍；独立方法签名是平的，推导路径与 `findMany` 一致。
3. **一个 API 一个语义**：`findManyAndCount` 是「查这批数据 + 数总数」，分页偏移是调用方的责任，签名与 `findMany` 对齐是刻意设计；分页方法是「分页是我的职责」。分开后文档、测试与将来演进互不污染。
4. **生态惯例**：Prisma 的 `findManyAndCount` 无 page 概念，Eloquent/Laravel 的 `paginate` 也是独立方法。

### D3：游标分页独立为 `paginateCursor`，与 `paginate` 分离（v4 裁决，推翻 v3 的判别联合方案）

- **v3 → v4 裁决**：v3 曾将两种模式合并进一个 `paginate`，用 `mode: "offset" | "cursor"` 判别联合区分返回值；v4 改为拆分为 `paginate` 与 `paginateCursor`。

1. **消除收窄摩擦**：判别联合要求调用方以 `res.mode` 收窄后才能访问 `total / nextCursor`，且会出现「不可达 else 分支」这类噪音代码；两个方法各自的返回类型是单一形状，签名平直，调用方写法即意图。
2. **条件返回类型不可行**：若用 `A extends { cursor: ... } ? CursorResult : OffsetResult` 按传参自动分派，最常见的游标循环写法首轮 `cursor: X | undefined` 会使 `A extends { cursor: ... }` 判定为 false，稳定推出错误的 OffsetResult 分支——正是 D2 第 2 条拒绝条件类型的原因。
3. **语义本就不同**：offset 分页面向「后台列表页」（需要 total），游标分页面向「大数据量遍历」（不执行 count），两者连返回值字段集都不同，分开后各自文档、测试互不纠缠。
4. **成本**：API 面多一个成员。经权衡，收窄摩擦是每次调用都要付的持续成本，而 API 成员是一次性的，拆分划算。命名取 `paginateCursor`（动词在前，与 `findMany / aggregate` 的命名风格一致）。
5. **不变的部分**：`paginateCursor` 底层仍走 `findMany` 现有 `cursor` 实现，不改造 `findMany` 本身、不新增 SQL 形态；`paginate` 不重载 `findManyAndCount`（D2 继续有效）。

## 4. 详细设计

### 4.1 `exists`

```ts
exists(args?: { where?: Where<S, K>; deleted?: DeletedMode }): Promise<boolean>
```

- 实现：委托现有查询引擎取 1 行，`take: 1`，不 select 全字段（只取主键），命中即 `true`。
- 软删除：`deleted` 语义与 `findMany` 完全一致（默认过滤已删除，`"only"` / `"include"` 同现有枚举）。
- 无 `where` 时等于「表非空」判断，允许。
- 错误处理：不抛业务错误，查询异常按现有错误通道上抛。

```ts
if (await db.user.exists({ where: { email } })) { ... }
```

### 4.2 单值聚合 `sum / min / max / avg`

```ts
type NumericField<S, K> = number | bigint | decimal 相关字段名（与 aggregate 现有约束一致）

sum<K2 extends NumericField>(field: K2, args?: { where?: Where<S, K>; deleted?: DeletedMode }): Promise<number | null>
min / max / avg 同签名
```

- 实现：内部调用 `aggregate({ _sum: { [field]: true }, where, deleted })`，解包返回；不复刻 SQL 编译。
- 空集语义：SQL 中 `SUM/MIN/MAX/AVG` 对空集返回 `NULL` → 统一映射为 `null`，不用 0 掩盖「没有数据」。
- 类型：沿现有 `decimalFields / bigintFields` 的处理规则，decimal 不做精度妥协（与 `aggregate` 返回类型一致，详见开放问题 §8.3）。
- 不提供 `count(field)` 变体：非空列统计用现有 `count({ where })`，有 NULL 列统计需求走 `aggregate({ _count })`，避免重载混乱。

```ts
const total = await db.order.sum("amount", { where: { status: "paid" } });
```

### 4.3 `paginate`（offset 分页）

```ts
interface PaginateArgs<S, K> extends Omit<FindArgs<S, K>, "skip" | "take" | "cursor"> {
  page?: number;      // 从 1 开始，默认 1
  pageSize?: number;  // 默认 20，上限建议 100（超出抛参数错误）
}
interface PaginateResult<S, K, P, I, O> {
  items: Result<S, K, P, I, O>[];
  total: number;    // 同 where 条件下的 count
  page: number;
  pageSize: number;
}

paginate<const P, const I, const O>(args?: PaginateArgs<S, K>): Promise<PaginateResult<S, K, P, I, O>>
```

- 实现：`count({ where, deleted })` + `findMany({ ...args, skip: (page-1)*pageSize, take: pageSize })`，与 `findManyAndCount` 的既有行为对齐；不强求同事务快照，与现状一致。
- `page <= 0` 抛参数错误；`orderBy` 不强制（与 `findMany` 一致），但文档需提示「无 orderBy 时深分页顺序不稳定」。
- `total` 为 0 时仍执行 `findMany`（返回空数组），行为简单可预测。
- 不接受 `cursor` 参数——游标需求走 `paginateCursor`，两方法互斥是类型层面的（`PaginateArgs` 中根本没有 cursor 字段），无运行时歧义。

```ts
const res = await db.user.paginate({
  where: { status: "active" },
  orderBy: { createdAt: "desc" },
  page: 3,
  pageSize: 50,
});
render(res.items, res.total); // 无需收窄
```

### 4.4 `paginateCursor`（游标分页）

- `findMany` 已有完整游标能力：`FindArgs.cursor`，keyset 实现（anchor 翻译为行比较 WHERE，并自动追加内部主键保证确定序，见 `src/core/engine.ts:92-136`）。
- `paginateCursor` 是其上的**三件套薄封装**，不新增 SQL 形态：

1. 自动 `skip: 1`——现有 `findMany` 游标行本身会出现在结果中，不跳过则每页首条与上一页末条重复；
2. 生成 `nextCursor`——取本页最后一条的唯一键回传，翻页样板逻辑收口；
3. pageSize 默认值与上限校验。

```ts
interface PaginateCursorArgs<S, K> extends Omit<FindArgs<S, K>, "skip" | "take" | "cursor"> {
  pageSize?: number;       // 默认 20，上限建议 100（超出抛参数错误）
  cursor?: S[K]["unique"]; // 起始游标；省略表示从头开始（首页调用）
}
interface PaginateCursorResult<S, K, P, I, O> {
  items: Result<S, K, P, I, O>[];
  pageSize: number;
  nextCursor: S[K]["unique"] | null; // 下一页游标；null 表示已到末页
}

paginateCursor<const P, const I, const O>(args: PaginateCursorArgs<S, K>): Promise<PaginateCursorResult<S, K, P, I, O>>
```

- 实现：单次 `findMany({ ...args, cursor, skip: cursor ? 1 : 0, take: pageSize })`，**不执行 count**。
- `nextCursor` 取本页最后一条记录的唯一键（如 `{ id: lastId }`）；本页不足 `pageSize` 条（或为空）时为 `null`。
- `orderBy` 不强制：引擎在游标模式下自动追加内部主键排序，无 orderBy 时按主键序仍可正确翻页；排序键含非唯一字段时由主键 tie-break 保证确定性。
- 继承 `findMany` 游标的现有约束与行为，不在本层特判：
  - cursor 与关系 orderBy 组合会抛错（`cursor cannot be combined with relation orderBy`，现有行为）；
  - **游标行（anchor）查不到时返回空数组**（现有行为）——即游标行在翻页途中被删除/软删会导致遍历提前终止，调用方需知晓此语义；是否需要改进属 `findMany` 游标本身的演进，不在本期范围。
- 软删除：`deleted` 语义与 `findMany` 一致。

```ts
let cursor: { id: number } | undefined;
for (;;) {
  const res = await db.user.paginateCursor({ where: { status: "active" }, orderBy: { id: "asc" }, pageSize: 100, cursor });
  await handle(res.items); // 无需收窄
  if (!res.nextCursor) break;
  cursor = res.nextCursor;
}
```

## 5. 兼容性

- 纯新增，不改动任何现有方法签名与行为，无回归面。
- `Where / FindArgs / DeletedMode / S[K]["unique"]` 直接复用现有类型，schema 泛型推导方式与 `findMany` 相同；游标分页底层完全走 `findMany` 现有 `cursor` 实现，不新增 SQL 形态。

## 6. 测试与验收要点

1. `exists`：命中/未命中、软删除三档（默认 / only / include）、无 where、`LIMIT 1` 实测（SQL 日志断言，不执行全表 count）。
2. 单值聚合：空集返回 `null`（非 0）、decimal/bigint 字段类型正确、`where` 生效、四种聚合逐一覆盖。
3. `paginate`：首页/中页/末页、越界页返回空数组、page=0 与 pageSize 超上限抛错、`total` 与 `count` 一致、`select/include/omit` 泛型结果类型正确；`findManyAndCount` 原有行为回归验证（证明未重载、未改动）。
4. `paginateCursor`：首页（省略 cursor）与后续页连续翻页无重复无遗漏（含边界数据）、`nextCursor` 为 null 时终止、游标行中途被删返回空数组（现有 findMany 语义，遍历终止）、与关系 orderBy 组合抛错（继承现有行为）、pageSize 超上限抛错、不执行 count（SQL 日志断言）、无 orderBy 时按主键序翻页正确。
5. 跨数据库：sqlite / mysql / postgres 三适配器下 `LIMIT 1`、`NULL` 聚合、游标 keyset 行为（含 `skip: 1` 跳过 anchor）一致。

## 7. 明确不做（评审基线）

- **重载 `findManyAndCount` 以兼容 `page / pageSize`**：理由见 §3 D2，此项为已裁决的否决方案。
- **改造 `findMany` / 新增 SQL 形态**：游标分页复用现有 cursor 实现，见 D3 第 5 条。
- `exists` 之外的动态方法族（`findByEmail` 等）：破坏类型推导。
- `findManyOrThrow`：无真实场景。
- `firstOrCreate / chunk / findManyByIds / latest / pluck`：有价值但不属于本次最小集合，列为后续候选，避免一次评审面过大。

## 8. 开放问题

1. `pageSize` 上限值（建议 100）是否可配置在 client 级选项？
2. `paginate` 是否提供 `omitTotal` 跳过 count 的高性能模式？（`paginateCursor` 已天然不含 count；此问题仅针对 offset 分页。建议本期不做，先保持简单）
3. decimal 字段经 `sum` 返回后的确切 TS 类型需在实现时与 `aggregate` 现有 `AggregateResult` 对齐，评审时不锁定具体写法。
4. `paginateCursor` 当前设计不返回 `total`；若评审要求提供，需接受每页一次 count 的代价，或降级为近似值——需评审裁决取舍。
