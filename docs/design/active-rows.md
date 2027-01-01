# 设计文档：活动记录（Active Row）——返回行直接可操作

- 状态：**已确认（v4，records 开关迁至 createClient 选项，进入实施）**
- 日期：2027-01-01
- 依据：tech-researcher 影响面调研报告（行对象产生路径、类型链、事务语义、测试兼容性均已有代码级证据）
- 关联：docs/design/quick-query-shortcuts.md（其 §7 否决的是 delegate 层动态方法族，与本方案「行对象固定方法」不同，不冲突）

## 修订记录

- v4（2027-01-01）：用户裁决——records 开关不放 `$extend`，改为 `createClient({ ..., records: false })` 选项；`$extend` 移除 records 参数并原样保留当前 client 的开关状态。D5 已改写。
- v3（2027-01-01）：用户确认四项裁决——① update 采用 A（重读整行返回）；② refresh() 纳入本期；③ 默认开启 + `$extend({ records: false })` 退出；④ 嵌套行全挂、类型严格对齐。§8 已结案。
- v2（2027-01-01）：主键策略裁决为影子注入（聪明模式）；新增 §6 预期行为示例。
- v1（2027-01-01）：初稿。

## 1. 目标语义

```ts
const user = await db.user.findFirst({ where: { id: 1 } });
await user.update({ name: "x" }); // 按主键更新
await user.delete(); // 按主键删除（软删配置下为软删除）
```

## 2. 关键设计决策

### D1：共享原型注入（推荐）——非自有属性、非包装器

| 方案                                                               | 对现有 ~200+ 处整行 `toEqual` 断言                        | JSON.stringify / {...row} 展开 | 每行成本            | 结论     |
| ------------------------------------------------------------------ | --------------------------------------------------------- | ------------------------------ | ------------------- | -------- |
| **共享原型**（方法挂 `Object.create(proto)` 的原型上，非自有属性） | ✅ 不受影响（实测通过）                                   | ✅ 方法不可见，行为不变        | 一次 setPrototypeOf | **采用** |
| 自有属性方法                                                       | ❌ 立即破坏几乎所有整行断言，用户 JSON 序列化也会带上方法 | —                              | —                   | 否决     |
| 包装器对象（独立 Record 类）                                       | ❌ 返回类型身份改变，等于换掉现有返回值语义               | —                              | —                   | 否决     |

- **已知限制（bun 1.5.0 实测）**：`toStrictEqual` 对带原型方法的整行同样通过（原型方法不计入比较）；`toEqual` 在 **TypeScript 类型层**要求字面量可赋给带方法的行类型（运行时不校验类型），下游用对象字面量写 `expect(row).toEqual({...})` 需改比较数据形状，见 `docs/client/queries.md` 活动行注意事项。深比较库可能把行判为非普通对象。方法全部从 `this` 读取字段值，行数据仍是自有属性。

| 维度                 | Proxy 方案（`new Proxy(row, handler)`，2027-01-01 实测后否决）                        | 共享原型       |
| -------------------- | ------------------------------------------------------------------------------------- | -------------- |
| 行为兼容（bun 实测） | `toEqual` / `JSON.stringify` / 展开 / `console` 均干净                                | 同等           |
| 方法身份             | 不稳定（`row.update !== row.update`，每次 get 产生新函数），需在 handler 内做绑定缓存 | 稳定           |
| 10 万行创建耗时      | 10.6ms（约 1.6 倍）                                                                   | 6.8ms          |
| 10 万行属性访问耗时  | 2.99ms（约 2 倍）                                                                     | 1.41ms         |
| exotic object 边角   | `ownKeys` / `get` / `has` 陷阱自证正确；调试器显示 Proxy 形态                         | 无             |
| 与挂载机制无关的难点 | 类型层 `Result` / `Payload` 交叉、事务捕获语义、嵌套行对齐、主键守卫均无法解决        | 同样需单独处理 |
| 适用边界             | 动态拦截（如未来的懒关系加载 `user.posts()`）                                         | 固定 5 个方法  |
| 裁决                 | 否决                                                                                  | 采用           |

### D2：挂载点——`Engine.project` 唯一出口

- 挂载点：`engine.ts` 的 `project`（212-327），覆盖 find 与全部写操作（create/update/upsert/delete/restore/forceDelete/createManyAndReturn/updateManyAndReturn）的返回行；方法闭包捕获**产生该行的 delegate**（client.ts `make` 工厂构建原型表 per-table 挂钩传入 engine）。

### D3：嵌套行（include 子行）同样挂载

- **运行时与类型严格对齐**：`project` 自递归，嵌套行与顶层行同厂；类型层 `Payload`（client-types.ts:206-217，公开导出类型）与 `Result`（289-293）同时交叉 `RowMethods`，不做「顶层有、嵌套没有」的区分。
- 嵌套行方法按其所属表的主键定位（`keyOf` 已支持复合主键，bulk-writes.ts:11-17）。

### D4：方法集（Phase 1）

```ts
interface RowMethods<S extends Spec, K extends keyof S> {
  update(data: S[K]["update"]): Promise<Result<S, K>>; // 按主键更新后重读整行（见待确认①）
  delete(): Promise<void>; // 映射 delegate delete（软删配置下为软删除，行为一致）
  forceDelete(): Promise<void>; // 物理删除
  restore(): Promise<void>; // 恢复软删除
  refresh(): Promise<void>; // 重读本行并就地覆盖自有字段（见待确认②）
}
```

- 定位：全部按主键 `keyOf(t, row)`，复合主键天然支持。
- 行不存在时与 delegate 现有语义一致——抛错，不静默。
- **投影缺主键 → 主键影子注入（v2 裁决：聪明模式，用户拍板）**：select 投影未包含主键列时，不抛错、不改用户投影——底层查询本就会取回主键列（`compiler.ts` 既有行为，不改 SQL 编译层），运行时物化投影行时将已取回的主键值以**非枚举自有属性**挂上行。实测（bun 1.5.0，6 断言全绿）：`toEqual({ email: ... })` 零修改通过、`JSON.stringify`/展开/`Object.keys` 均不含影子列、`row.id` 可正常读取供 `keyOf` 定位。类型层不变（影子主键不进 TS 类型）。**唯一边界：`distinct` 查询跳过回挂**——去重已在查询内部完成，物化阶段不再回挂主键，投影缺主键时调用方法回退为抛 `RECORD_NO_PRIMARY_KEY`。复合主键同样整体回挂已取回的全部 `@@id` 列，无「缺一列」分支。
- 事务语义：方法捕获产生它的 delegate。事务内行在事务外调用 → `TRANSACTION_CLOSED`（复用现有检查，client.ts:141-143）；事务外行在活动事务内调用 → 自动加入事务（AsyncLocalStorage，client.ts:173）。两条规则写入文档，类型层不做区分（极简）。

### D5：默认开启，退出开关放在 `createClient` 选项（v4 裁决）

- **默认开启**；关闭方式：`createClient({ adapter, ..., records: false })`。**不放进 `$extend`**：records 是 client 实例级语义，与 `omit`/`virtuals` 这类模型扩展选项不同。

- 类型层：`createClient` 泛型推断 `R extends boolean = true`（`records?: R`），返回类型经 `WithRecords<Spec, R>` 决定行方法有无；Spec 仍承载 `records?: boolean` 字段。运行时默认 true，显式 false 时不挂原型、不做影子主键回挂。
- `$extend` 移除 `records` 参数，重建 client 时把当前 `records` 原样传递——保证「`records:false` 的 client 经 `$extend({ omit })` 后仍然关闭」（运行时与类型一致）。WithRecords 在 createClient 出口一次性应用，无需在 $extend 层叠布尔覆盖规则（原层叠规则废除）。

### D6：不实现（本期基线）

- `save()` / `new User({...}).save()` 实例化语义：create() 已覆盖创建，无构造器需求不引入。
- 行方法上的关系写操作（如 `user.posts.create(...)`）：嵌套写已有 delegate 层实现，行上不重复；关系读取见 docs/design/active-row-relations.md（已裁决关系名直挂 + 多关系维持 include）。
- 动态方法族、per-model 粒度开关（Phase 2 候选）。

## 3. 影响面（调研实证）

- **必然触碰**：`engine.ts`（project 出口挂钩）、`client-types.ts`（Result/Payload 交叉 RowMethods + WithRecords）、`client.ts`（$extend 管道 + 原型工厂）、`schema/generate.ts`（Spec 承载 records 标志，仿 omitted）、**select 编译层**（影子主键：查询投影自动追加主键列，src/query 编译路径）、文档中英多份。
- **已知必然成本**：test/types/display-cases.ts 的悬停文本断言会因 Result 增加方法而变化，需同步更新（类型面变化的直接后果，非缺陷）。

## 6. 预期行为示例（行为基准）

```ts
// 核心体验
const user = await db.user.findFirst({ where: { email: "a@b.c" } });
await user.update({ name: "x" }); // 重读整行返回
await user.delete(); // 软删配置下为软删除；restore()/forceDelete()/refresh() 同理

// 聪明模式：投影没查主键，方法照常可用（影子主键注入）
const proj = await db.user.findFirst({ select: { email: true } });
await proj.delete(); // ✅ 正常定位；row.email 与断言行为与现状完全一致
JSON.stringify(proj); // {"email":"..."} —— 影子主键不可见

// 嵌套行
const post = await db.post.findFirst({ include: { author: true } });
await post.author.update({ name: "新名" });

// 事务：事务内行出事务抛 TRANSACTION_CLOSED；事务外行在事务内自动加入
// distinct 行方法抛 RECORD_NO_PRIMARY_KEY（唯一回退场景）
// createClient({ adapter, records: false }) 后该 client 运行时与类型均无方法；其 $extend 扩展保持关闭
```

## 7. 测试与验收要点（预告）

1. 方法行为：update/delete/restore/forceDelete 各自按主键生效、行不存在抛错；投影行影子主键注入后方法可用且 `toEqual`/`JSON.stringify`/展开/`Object.keys` 均不含影子列；distinct 查询行抛 `RECORD_NO_PRIMARY_KEY`（唯一回退场景）；复合主键行整组 `@@id` 列注入。
2. 兼容性：现有全套 `toEqual` 断言零修改通过（共享原型的核心承诺）；`JSON.stringify`/展开/`Object.keys` 不含方法。
3. 嵌套行：include 子行方法可用、类型有提示、悬停显示更新后断言通过。
4. 事务：事务内行出事务抛 `TRANSACTION_CLOSED`；事务外行在事务内自动加入并随后续 commit 生效。
5. 开关：`createClient({ records: false })` 后运行时无方法（typeof undefined）、类型无方法提示，且不影挂主键；经 `$extend({ omit })` 扩展后保持关闭；`records` 默认省略时为开启。
6. 三库矩阵（postgres/mysql/mariadb）回归 + 新用例全覆盖（无 sqlite 适配器）。

## 8. 待确认问题（已于 v3 裁决，开关入口经 v4 修订）

1. **update 返回值**：✅ 裁决 A——重读整行返回 `Result<S, K>`（虚拟字段/时间戳准确；复用 delegate 现有 readback 路径）。
2. **refresh()**：✅ 纳入本期——重读本行并就地覆盖自有字段，返回 void；与 update 重读共用实现路径。
3. **默认开启**：✅ 默认开启；退出入口按 v4 裁决为 `createClient({ records: false })`，`$extend` 不接受 `records` 并原样保留当前客户端的开关状态（原 v3 的 `$extend` 布尔层叠规则作废）。
4. **嵌套行**：✅ 全部挂载（含 include 子行），Result 与 Payload 类型同时交叉 RowMethods，运行时与类型严格对齐。
