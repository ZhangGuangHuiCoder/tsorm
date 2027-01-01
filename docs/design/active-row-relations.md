# 设计文档：活动行关系读取（Active Row Relations）

- 状态：**已确认（v2，进入实施）**
- 日期：2027-01-01
- 关联：`docs/design/active-rows.md`（本设计修订其 D6「行方法上的关系操作本期不实现」，仅开放**读取**，写入仍不实现）

## 修订记录

- v2（2027-01-01）：用户裁决三项——① D1 选 A（关系名直挂）；② 一次加载多个关系维持 `include` 写法，不新增批量加载方法；③ 已 `include` 的关系维持数据字段遮蔽同名方法，不重查。D1、D6 与 §6 已结案。
- v1（2027-01-01）：初稿。

## 1. 目标与范围

```ts
const user = await db.user.findFirst({ where: { email: "alice@example.com" } });
await user.posts(); // 该用户的所有文章
await user.posts({ where: { published: true }, orderBy: { createdAt: "desc" }, take: 5 });

const post = await db.post.findFirst({ where: { id: 1 } });
await post.author(); // 该文章的作者
```

- **目标**：以现有 `include` + 活动行原型为基础做薄封装，不改动 SQL 编译层、适配器与 schema 文件。
- **非目标**：关系写入（`user.posts.create(...)` 等）、关系计数/聚合方法、预加载缓存与脏标记、Proxy 懒加载属性（active-rows.md D1 已否决）。

## 2. 关键设计决策

### D1：API 形态——关系名直挂（裁决 A）

| 方案                       | 调用形态                                    | 优点                                                                                      | 代价                                                                      |
| -------------------------- | ------------------------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| **A. 关系名直挂（采用）**  | `await user.posts()`、`await post.author()` | 最自然、零命名规则、运行时与类型改动最小；与 active-rows.md D6 中 `user.posts` 的直觉一致 | `include` 后自有数据属性遮蔽同名原型方法；关系名不得与 5 个既有行方法重名 |
| B. 统一方法 + 关系名字面量 | `await user.$rel("posts")`                  | 永不与字段或方法冲突；`include` 后仍可按需重查                                            | 每次调用多传一个字符串，类型层需按关系名做条件映射                        |
| C. 前缀方法                | `await user.loadPosts()`                    | 永不冲突，类型映射简单                                                                    | 需记 `load` 前缀；与已有 `user.posts` 直觉不符                            |

- 未 `include` 时属性是方法，已 `include` 时属性是数据——这正是懒加载/预加载统一的常见语义，TypeScript 能精确反映，不会静默出错（对数组调用会得到明确的编译错误）。
- 与共享原型「非自有属性」的核心承诺一致：`Object.keys` / `JSON.stringify` / `toEqual` 均不受影响。
- 极简：无需新增命名空间或前缀规则。
- **保留名处理（不改 parser）**：关系名与 5 个既有行方法（`update` / `delete` / `forceDelete` / `restore` / `refresh`）重名时，运行时跳过该关系方法、类型层映射排除这 5 个键，核心行方法始终优先。无需改动 schema 解析层，对既有 schema 零破坏性。

### D2：运行时实现——复用 `include` 路径

- 实现位置：`src/core/active-record.ts` 的 `createRowPrototypes`；在既有 5 个方法外，按 `Object.values(t.relations)` 为每个关系挂一个不可枚举方法。

```ts
for (const r of Object.values(t.relations)) {
  if (r.name in methods) {
    continue; // 核心行方法优先
  }
  methods[r.name] = async function (this: any, args?: any) {
    const row = await delegate.findUniqueOrThrow({ where: whereOf(this), include: { [r.name]: args ?? true } });
    return row[r.name];
  };
}
```

- `Engine.project` 对 `include` 的递归逻辑（`src/core/engine.ts:264-317`）已经处理了 owner、反向、多对多 junction、多态反向关系，`related` 编译（`src/query/compiler.ts:289-316`）已经支持 `where` / `deleted` / `orderBy` / `skip` / `take` / `select` / `include` / `omit`，并统一应用软删除可见性。
- 关系结果经 `project` 递归装配，因此返回行**自动带活动行方法**（包括嵌套行）。
- 零编译层、零适配器、零 schema 元数据改动。
- 代价是每次调用 2 次查询（主键点查主表 + `related` 查关系），与按需懒加载语义相符；若需一次取多个关系，仍用 `include` 预加载。
- `whereOf(this)` 主键守卫：主键缺失（distinct 投影）抛 `RECORD_NO_PRIMARY_KEY`；主表行已删除抛 `NOT_FOUND`；事务内行在事务外调用抛 `TRANSACTION_CLOSED`，事务外行在活动事务内自动加入——与 5 个既有方法完全一致。

### D3：参数与返回类型

| 关系                   | 方法签名（概念）     | 参数                                                                                                                                   | 返回                                                                             |
| ---------------------- | -------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| to-many (`many: true`) | `user.posts(args?)`  | 对齐 `include` 子选项：`where` / `orderBy` / `skip` / `take` / `select` / `include` / `omit` / `deleted`（不含 `cursor` / `distinct`） | `Promise<Result<S, Target, P, I, O>[]>`                                          |
| to-one (`many: false`) | `post.author(args?)` | 仅 `select` / `include` / `omit` / `deleted`（与现有 `include` 对单关系的校验一致：拒绝 `where` / `orderBy` / `skip` / `take`）        | `Promise<Result<S, Target, P, I, O> \| null>`（按 `nullable` 决定是否含 `null`） |

- 关系方法定义在 `RowMethods<S, K>` 上，由 `RowMethodsOf` 与 `WithRecords` 统一控制：`records: false` 时类型与运行时同时消失。
- 返回行沿用 `Result`，因此关系方法可链式调用：`await (await post.author())?.posts()`。
- `select` 投影行同样带关系方法（通过影子主键定位），与既有 5 个方法一致。

### D4：语义边界（继承现有行为，不另造规则）

- **软删除**：关系目标表的可见性由 `args.deleted` 决定，默认遵循目标表 `@@softDelete`；单关系目标被软删时继承 `SOFT_DELETED_RELATION`，与 `include` 一致。
- **投影/omit**：关系方法参数里的 `select` / `include` / `omit` 直接透传给 `include` 子选项，结果不带本行字段。
- **嵌套行**：`include` 递归装配的活动行同样拥有关系方法，按其自身表主键定位。
- **`distinct`**：跳过影子主键回挂，关系方法同既有 5 个方法抛 `RECORD_NO_PRIMARY_KEY`。
- **已加载不重查**：`include` 预加载后关系字段是自有数据属性，遮蔽同名原型方法，维持数据不重查；不引入缓存、脏标记或批量加载方法。按需读取的关系方法每次调用重新查询。

### D5：类型可行性探针（实施前必须先验证）

- **类型展开边界（历史实测）**：`Payload` 外提 `Simplify` 触发 tsc OOM；`Result` 外提 `RowMethodsOf` 改变 `test/unit/types.test.ts` 的 4 个悬停显示快照。关系方法返回 `Result<S, Target, ...>` 引入**跨表递归**；schema 存在自关系（`Category.children`、`User.following`），可能触发 TS2589 或显示快照变化。
- **类型探针（实施第一步）**：`RowMethods` 加入关系方法后运行 `tsc -p tsconfig.types.json --noEmit` 与 `bun test test/unit/types.test.ts`，确认无递归报错且悬停快照不变；快照变化则同步更新，OOM/递归超限则改用「仅顶层行挂关系方法」或更轻的返回类型别名。

### D6：多关系一次读取与已加载语义（裁决）

- **多关系维持 `include`**：一次读取多个关系继续使用 `db.user.findFirst({ ..., include: { posts: true, profile: true } })`，不新增 `load` 等批量加载方法。
- **已加载不重查**：`include` 已加载的关系以自有数据属性留在行上，遮蔽同名原型方法；活动行不因引入关系方法而发起额外查询，也不覆盖已加载字段。
- **to-one 参数**：沿用现有 `include` 对单关系的校验，仅 `select` / `include` / `omit` / `deleted`，拒绝 `where` / `orderBy` / `skip` / `take`。

## 3. 影响面

- `src/core/active-record.ts`：集中活动行类型（`RowMethods` / `RelationReader` / `WithRecords`）、原型工厂（`createRowPrototypes`）与投影装配（`attachActiveRow`）。
- `src/core/client.ts`、`src/core/engine.ts`、`src/core/client-types.ts`：仅保留调用与类型接入点；`src/index.ts` 公开导出符号不变。
- `docs/client/queries.md`、`docs/zh/client/queries.md`、`docs/reference/client-api.md`、`docs/zh/reference/client-api.md`、`examples/demo.ts`：补充关系读取示例与注意事项。
- `docs/design/active-rows.md`：D6 修订为「关系写入不实现，关系读取见 active-row-relations.md」。

## 4. 预期行为示例

```ts
const user = await db.user.findFirst({ where: { email: "alice@example.com" } });
await user.posts(); // Post[]，每项都是活动行
await user.posts({ where: { published: true }, select: { id: true, title: true } });
await (await user.posts({ take: 1 }))[0].author(); // 链式回到 User

const post = await db.post.findFirst({ where: { id: 1 } });
await post.author(); // User | null
await post.author({ select: { email: true } }); // 投影行同样带关系方法

// include 预加载后，数据字段遮蔽同名方法（运行时与类型一致）
const withPosts = await db.user.findFirst({ where: { id: 1 }, include: { posts: true } });
withPosts.posts; // Post[]，不再是函数

// 与既有活动行规则一致
await db.$transaction(async (tx) => {
  const u = await tx.user.findFirst({ where: { id: 1 } });
  await u.posts(); // 加入事务
});
// createClient({ records: false }) 后无关系方法
```

## 5. 测试与验收要点

1. to-many 读取：无参、带 `where` / `orderBy` / `skip` / `take` / `select` / `include` / `omit` / `deleted`，返回行仍是活动行。
2. to-one 读取：非空、可空（`null`）、投影、软删除目标抛 `SOFT_DELETED_RELATION`；类型层拒绝 `where` / `skip` / `take` / `orderBy`。
3. 全部关系形态：owner 一对多、反向一对一、多对多 junction（`user.following` / `post.tags`）、自关系、多态反向（`post.attachments`）。
4. 兼容既有规则：投影行影子主键、`distinct` 回退 `RECORD_NO_PRIMARY_KEY`、`records: false`、事务内外边界、嵌套行链式调用、`toEqual` / `JSON.stringify` / `Object.keys` 不含方法与关系数据。
5. 类型快照：`test/unit/types.test.ts` 与 `tsc -p tsconfig.types.json --noEmit` 通过；`include` 后属性为数据而非方法，且不产生额外查询。
6. 三库矩阵（postgres / mysql / mariadb）全量回归。

## 6. 裁决结案

1. **D1 API 形态**：✅ 选 A——关系名直挂（`user.posts()`）。
2. **多关系一次读取**：✅ 维持 `include`，不新增批量加载方法；已 `include` 的关系不重查。
3. **to-one 参数范围**：✅ 沿用 `include` 的校验，仅 `select` / `include` / `omit` / `deleted`。
