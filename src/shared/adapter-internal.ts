/**
 * 适配器层统一入口：三方言共用的符号全部从这里 re-export。
 * 新增适配器时，只需 import 本文件 + 本方言的 driver 即可，不用翻 9 个模块。
 *
 * 只聚合 core/schema/migrations/shared/query 五个领域的"适配器专用"导出；
 * 方言独有的 node 内置和第三方驱动 import 不在这里。
 */

// ─── core/dialect ──────────────────────────────────────────
export { BaseDialect } from "../core/dialect.js";

// ─── core/adapter ──────────────────────────────────────────
export type { Adapter, Capabilities, RuntimeAdapter, TransactionOptions } from "../core/adapter.js";

// ─── core/migration ─────────────────────────────────────────
export { createProvider, createDatabaseFlow, pushSection } from "../core/migration.js";

// ─── core/transport ─────────────────────────────────────────
export { createAdapter, singletonConnect, createPoolRuntime, openRuntime } from "../core/transport.js";
export type { ConnectConfig, PoolHooks } from "../core/transport.js";

// ─── schema/model ───────────────────────────────────────────
export type { Column, Schema } from "../schema/model.js";
export { internalColumnName, internalObjectName, internalTableName, referentialActions } from "../schema/model.js";

// ─── migrations/provider ─────────────────────────────────────
export { MigrationError } from "../migrations/provider.js";
export { columnChanges, scratchDatabase, structuralIndexKey } from "../migrations/provider.js";
export type { Connection, Datasource, MigrationProvider, Scratch, Section } from "../migrations/provider.js";

// ─── migrations/diff ────────────────────────────────────────
export { historyTable, balanced, checksIn, leadingIdentifier, splitTopLevel, unquote, squash } from "../migrations/diff.js";
export type { DbColumn, DbIndex, DbModel, DbTable, TableChange } from "../migrations/diff.js";

// ─── query/json-predicate ───────────────────────────────────
export { jsonPath, jsonPredicate } from "../query/json-predicate.js";

// ─── shared/index ───────────────────────────────────────────
export { OrmError, fail, quoteIdentifier, historyTableDDL, encode as encodeScalar, hashedName, connectionURL, safeInteger, bigintsAsText, dateGroupKey, scalarGroupKey, parameterValue, literal } from "./index.js";
