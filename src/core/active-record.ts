/**
 * ActiveRecord（活动行）：集中行方法类型、共享原型工厂与投影装配。
 *
 * 行方法按产生该行的 delegate 与行主键定位执行；关系读取复用 `include` 路径，
 * 不改动 SQL 编译层。核心方法与已加载字段在类型与运行时均优先于关系读取方法。
 *
 * Active rows: row method types, shared prototype factory and projection attachment.
 * Methods resolve against the delegate that produced the row and the row's primary key;
 * relation readers reuse the `include` path without touching the SQL compiler.
 */
import { internalModelKey, internalPrimaryKey, type Schema, type Table } from "../schema/model.js";
import { keyOf } from "./bulk-writes.js";
import { OrmError } from "../shared/index.js";
import type { Include, OmitFields, ProjectionInput, Query, Result, Select, Spec, Target } from "./client-types.js";

// ─── 类型层 ────────────────────────────────────────────────────────────────

/** Arguments of a to-many relation read: aligned with `include` sub-options. */
type RelationArgs<S extends Spec, K extends keyof S, P, I, O> = Pick<Query<S, K>, "where" | "deleted" | "orderBy" | "skip" | "take"> & ProjectionInput<S, K, P, I, O>;

/** A to-one relation read accepts projection options only, matching `include` validation. */
type SingleRelationArgs<S extends Spec, K extends keyof S, P, I, O> = Pick<RelationArgs<S, K, P, I, O>, "deleted" | "select" | "include" | "omit">;

type CoreRowMethodName = "update" | "delete" | "forceDelete" | "restore" | "refresh";

type RelationMethodArgs<S extends Spec, K extends keyof S, R extends keyof S[K]["relations"], P, I, O> = S[K]["relations"][R]["many"] extends true ? RelationArgs<S, Target<S, K, R>, P, I, O> : SingleRelationArgs<S, Target<S, K, R>, P, I, O>;

type RelationValue<S extends Spec, K extends keyof S, R extends keyof S[K]["relations"], P, I, O> = S[K]["relations"][R]["many"] extends true
  ? Result<S, Target<S, K, R>, P, I, O>[]
  : Result<S, Target<S, K, R>, P, I, O> | (S[K]["relations"][R]["nullable"] extends true ? null : never);

/** A single relation reader; named so editor hovers stay short. */
export type RelationReader<S extends Spec, K extends keyof S, R extends keyof S[K]["relations"]> = <
  const P extends Select<S, Target<S, K, R>> | undefined = undefined,
  const I extends Include<S, Target<S, K, R>> | undefined = undefined,
  const O extends OmitFields<S, Target<S, K, R>> | undefined = undefined,
>(
  args?: RelationMethodArgs<S, K, R, P, I, O>,
) => Promise<RelationValue<S, K, R, P, I, O>>;

/**
 * 按关系名生成的关系读取方法：以本行主键定位，按需读取关系数据。
 * 与核心 5 个行方法重名、或已被投影字段占用的关系名被排除，核心方法与已加载数据始终优先。
 * Relation readers keyed by relation name; names colliding with core row methods or already projected fields are excluded.
 */
type RelationMethods<S extends Spec, K extends keyof S, Exclude extends string> = {
  [R in keyof S[K]["relations"] as R extends CoreRowMethodName | Exclude ? never : R]: RelationReader<S, K, R>;
};

/**
 * 查询与写操作返回行携带的操作方法：按产生该行的 delegate 与行主键定位执行。
 * 嵌套行同样携带，方法按其所属表的主键定位。
 * Methods carried by returned query and write rows: resolved against the delegate that produced
 * the row and the row's primary key. Nested rows carry them too, keyed by their own table.
 */
export type RowMethods<S extends Spec, K extends keyof S, Exclude extends string = never> = {
  /** 按主键更新并返回重读的整行。Updates by primary key and returns the re-read row. */
  update(data: S[K]["update"]): Promise<Result<S, K, undefined, undefined>>;
  /** 按主键删除；软删配置下为软删除。Deletes by primary key; soft-delete models soft-delete. */
  delete(): Promise<void>;
  /** 按主键物理删除。Physically deletes by primary key. */
  forceDelete(): Promise<void>;
  /** 按主键恢复软删除。Restores a soft-deleted row by primary key. */
  restore(): Promise<void>;
  /** 按主键重读并就地覆盖行字段，返回 `void`。Re-reads by primary key and overwrites the row in place, returning `void`. */
  refresh(): Promise<void>;
} & RelationMethods<S, K, Exclude>;

/** 活动行方法；`createClient({ records: false })` 后由 `WithRecords` 置 false 并移除。Active-row methods; `WithRecords` drops them once `records` is false. */
export type RowMethodsOf<S extends Spec, K extends keyof S, Exclude extends string = never> = S[K]["records"] extends false ? {} : RowMethods<S, K, Exclude>;

/**
 * `createClient({ records })` 的类型层开关：`false` 将各模型的 `records` 置为 false 以移除行方法；
 * `true` 或省略时原样返回 S（生成的 Spec 默认带 `records: true`），不包一层映射以保持 `Client<Models>` 引用简洁。
 * `$extend` 不改动该标志，因此扩展后的客户端自动沿用。
 * The type-level switch of `createClient({ records })`: `false` sets each model's `records` flag to
 * false so row methods are dropped; `true` or omitted returns `S` unchanged (generated specs already
 * carry `records: true`), keeping the `Client<Models>` reference intact.
 * `$extend` does not change this flag, so extended clients inherit it.
 */
export type WithRecords<S extends Spec, R> = [R] extends [false] ? { [K in keyof S]: { [F in keyof S[K]]: F extends "records" ? false : S[K][F] } } : S;

// ─── 运行时 ────────────────────────────────────────────────────────────────

/** Per-table row prototypes; null-prototype map so a table named `__proto__` never hits a setter. */
export type RowPrototypes = Record<string, object | undefined>;

/**
 * Build one shared prototype per table once all model delegates exist on `client`.
 * Methods close over the delegate that produced the row: a row born in a transaction stays
 * bound to it (raising TRANSACTION_CLOSED outside) and an outer row called inside a transaction joins it.
 */
export function createRowPrototypes(schema: Schema, client: Record<string, any>, enabled: boolean): RowPrototypes {
  const rowProtos: RowPrototypes = Object.create(null);
  if (!enabled) {
    return rowProtos;
  }
  for (const t of Object.values(schema.tables)) {
    const delegate = client[internalModelKey(t)];
    const proto: Record<string, any> = {};
    const keys = internalPrimaryKey(t);
    // Rows whose projection lacks the primary key (distinct only) cannot locate themselves.
    const whereOf = (row: any) => {
      for (const key of keys) {
        if (row[key] === undefined) {
          throw new OrmError("RECORD_NO_PRIMARY_KEY", `${t.name} row methods need the primary key, which this projection does not include`);
        }
      }
      return keyOf(t, row);
    };
    const methods: Record<string, any> = {
      /** Updates by primary key and returns the re-read row. */
      async update(this: any, data: any) {
        return delegate.update({ where: whereOf(this), data });
      },
      async delete(this: any) {
        await delegate.delete({ where: whereOf(this) });
      },
      async forceDelete(this: any) {
        await delegate.forceDelete({ where: whereOf(this) });
      },
      async restore(this: any) {
        await delegate.restore({ where: whereOf(this) });
      },
      /** Re-reads the row by primary key and overwrites the row's own fields in place. */
      async refresh(this: any) {
        const fresh = await delegate.findUniqueOrThrow({ where: whereOf(this) });
        for (const key of Object.keys(this)) {
          if (!Object.hasOwn(fresh, key)) {
            delete this[key];
          }
        }
        Object.assign(this, fresh);
      },
    };
    // Relation readers reuse the include path so all relation shapes, soft-delete visibility
    // and nested active-row prototypes behave identically to `include`. Core methods win on collisions.
    for (const r of Object.values(t.relations)) {
      if (r.name in methods) {
        continue;
      }
      methods[r.name] = async function (this: any, args?: any) {
        const row = await delegate.findUniqueOrThrow({ where: whereOf(this), include: { [r.name]: args ?? true } });
        return row[r.name];
      };
    }
    // Non-enumerable descriptors: `for (const k in row)` sees data fields only, just like JSON/spread.
    for (const [name, value] of Object.entries(methods)) {
      Object.defineProperty(proto, name, { value, writable: true, configurable: true, enumerable: false });
    }
    rowProtos[t.name] = proto;
  }
  return rowProtos;
}

/**
 * Attach the shared prototype to a projected row. When the query selected primary key columns
 * but the projection omitted them, reattach them as non-enumerable own properties (invisible to
 * equals, JSON, spreads and Object.keys). Distinct queries skip the shadow: deduplication has
 * already happened, and a projection without the key should raise RECORD_NO_PRIMARY_KEY.
 */
export function attachActiveRow(projected: Record<string, any>, row: Record<string, any>, t: Table, proto: object, shadow: boolean): void {
  if (shadow) {
    for (const key of internalPrimaryKey(t)) {
      if (!Object.hasOwn(projected, key)) {
        const value = row[key];
        if (value !== undefined) {
          Object.defineProperty(projected, key, { value, writable: true, enumerable: false, configurable: true });
        }
      }
    }
  }
  Object.setPrototypeOf(projected, proto);
}
