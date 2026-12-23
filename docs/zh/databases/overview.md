---
description: MySQL / MariaDB 和 PostgreSQL 的能力、类型映射与行为差异。
---

# 能力对比

- 两种数据库共用模型语法、生成的类型和客户端 API，配置细节见各数据库页面。

## 概要

| 项目       | MySQL / MariaDB               | PostgreSQL         |
| ---------- | ----------------------------- | ------------------ |
| 服务器版本 | MySQL 8.0.16+ / MariaDB 10.6+ | 14+                |
| 驱动       | `mariadb`                     | `pg`               |
| 连接方式   | 连接池，大小可配置            | 连接池，大小可配置 |
| 参数占位符 | `?`                           | `$1`、`$2`         |
| 标识符引号 | 反引号                        | 双引号             |

## 客户端能力

- 对应 [`db.$capabilities`](../client/overview.md#读取数据库能力) 的字段：

| 字段              | MySQL / MariaDB | PostgreSQL |
| ----------------- | --------------- | ---------- |
| `returning`       | 否              | 是         |
| `isolationLevels` | 全部三种        | 全部三种   |

## 功能差异

| 功能                                         | MySQL / MariaDB | PostgreSQL |
| -------------------------------------------- | --------------- | ---------- |
| CRUD、关系查询、嵌套写入、聚合               | 支持            | 支持       |
| 软删除、类型化 JSON、虚拟字段                | 支持            | 支持       |
| 版本化迁移                                   | 支持            | 支持       |
| `createManyAndReturn`、`updateManyAndReturn` | 支持 ¹          | 支持       |
| `upsert`                                     | 支持 ²          | 支持       |
| 迁移失败时自动回滚                           | 逐条提交 ³      | 支持       |

1. MySQL / MariaDB 没有 `RETURNING`：批量返回采用逐条写入和主键回读，见[新增](../client/create.md#数据库差异)与[更新](../client/update.md#数据库差异)。
2. 条件允许时使用单条原生语句：PostgreSQL 用 `ON CONFLICT DO UPDATE`，MySQL 用 `ON DUPLICATE KEY UPDATE`；MySQL 条件更严格，见 [upsert](../client/update.md#upsert)。
3. MySQL 的 DDL 隐式提交；每个迁移只做一件事，失败时手动检查后再用 `resolve` 处理。隔离级别见[事务](../client/transactions.md#隔离级别)。

## 类型映射

| 模型类型              | MySQL / MariaDB               | PostgreSQL                                |
| --------------------- | ----------------------------- | ----------------------------------------- |
| `int`、`bigint`       | `BIGINT`                      | `BIGINT`                                  |
| 数值 `@unsigned`      | `UNSIGNED` 修饰符             | `CHECK (列 >= 0)`                         |
| `number`              | `DOUBLE`                      | `DOUBLE PRECISION`                        |
| `decimal(p, s)`       | `DECIMAL(p, s)`               | `NUMERIC(p, s)`                           |
| `string`、`string(n)` | `VARCHAR(n)`                  | `VARCHAR(n)`                              |
| `text`                | `LONGTEXT`                    | `TEXT`                                    |
| `boolean`             | `TINYINT(1)` + 取值 `CHECK`   | `BOOLEAN`                                 |
| `datetime`            | `DATETIME(3)`                 | `TIMESTAMP(3) WITH TIME ZONE`             |
| `timestamp`           | `BIGINT`                      | `BIGINT`                                  |
| `json<T>`             | `JSON`                        | `JSONB`                                   |
| `bytes`               | `LONGBLOB`                    | `BYTEA`                                   |
| 字符串联合            | `VARCHAR(191)` + 枚举 `CHECK` | `VARCHAR(191)` + 枚举 `CHECK`             |
| `int @id @auto`       | `BIGINT` + `AUTO_INCREMENT`   | `BIGINT` + `GENERATED ALWAYS AS IDENTITY` |

- `string(n)` 省略长度时 `n` 取 191，因此 `string` 在两个数据库上映射为可索引的 `VARCHAR(191)`，见[为什么 `string` 默认是 191](../schema/overview.md#为什么-string-默认是-191)。
- `text` 不限长度（MySQL 为 `LONGTEXT`，其余为 `TEXT`），且不能作为键或索引，因为 MySQL 无法直接索引 `LONGTEXT`。
- 客户端结果类型在各适配器上一致，但存储精度和数据库限制仍有差异：

| 模型类型                | 客户端值                                                           |
| ----------------------- | ------------------------------------------------------------------ |
| `int`                   | 安全范围内的 `number`，超出范围报 `NUMERIC_OVERFLOW`，保持整数精度 |
| `bigint`                | 十进制整数字符串，保持整数精度                                     |
| `number`                | 有限的 `number`                                                    |
| `decimal`               | 字符串，例如 `"1234.50"`                                           |
| `string`                | `string`，长度校验按 Unicode 码点计数                              |
| `text`                  | `string`，不限长度                                                 |
| `boolean`               | `boolean`                                                          |
| `datetime`、`timestamp` | `Date` 对象                                                        |
| `json<T>`               | 经过结构校验的 JSON 值                                             |
| `bytes`                 | `Uint8Array`                                                       |
| 字符串联合              | TypeScript 字符串联合                                              |
| `int @id @auto`         | `number`，创建时自动生成                                           |

- 生成的外键继承目标字段的类型和长度
- `@map` 和 `@@map` 只改变列名和表名，不改变类型。

## 通用查询语义

- 空集合过滤：`in: []` 不匹配，`notIn: []` 匹配全部；`NULL` 升序在前、降序在后；排序稳定（自动追加主键）；关系分页按每个父记录独立计算，每批最多 200 个父键。

## 仍然存在的差异

- **字符串语义**：排序规则、大小写、`LIKE` 和尾随空格比较遵循各数据库自身的规则。
- **索引限制与并发**：索引字节数、行大小、锁、死锁和事务冲突由服务器决定。

## 下一步

- [适配器](./adapters/overview.md)：各适配器的连接选项与类型细节
- [版本化迁移](./migrations.md)：把结构变更应用到真实数据库
- [事务](../client/transactions.md)：隔离级别与失败语义
