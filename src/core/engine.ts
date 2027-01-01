import { visibleWhere } from "../query/predicates.js";
import { relationUpdate } from "./relation-writes.js";
import { randomUUID } from "node:crypto";
import { internalOmitted, internalPrimaryKey, type Schema, type Table, type Relation } from "../schema/model.js";
import { childOf, createChildren, keyOf, insertedKey, junctionTable } from "./bulk-writes.js";
import type { RuntimeAdapter, Session } from "./adapter.js";
import { StatementCompiler } from "../query/compiler.js";
import { nullsFirst, sortOrder } from "../query/predicates.js";
import type { Statement } from "../query/compiler.js";
import { OrmError, fail, checkObject, checkOptions, safeInteger } from "../shared/index.js";
export class Engine extends StatementCompiler {
  constructor(
    schema: Schema,
    adapter: RuntimeAdapter,
    readonly session: Session,
    /** Per-table row prototype from the client's record methods; absent when records are disabled. */
    readonly rowPrototypes?: Record<string, object | undefined>,
  ) {
    super(schema, adapter);
  }
  execute(node: Statement) {
    if (node.kind === "delete" && node.table.softDelete) {
      if (node.physical) {
        return this.session.execute(this.compile({ ...node, table: { ...node.table, softDelete: undefined } }));
      }
      return this.session.execute(
        this.compile({
          kind: "update",
          table: node.table,
          where: node.where,
          data: this.updateValues(node.table, { [node.table.softDelete]: new Date() }, true),
        }),
      );
    }
    return this.session.execute(this.compile(node));
  }
  async count(t: Table, args: any = {}): Promise<number> {
    checkOptions(args, "count", "where", "distinct", "deleted");
    this.validate(t, { where: args.where, distinct: args.distinct, deleted: args.deleted });
    const distinct = args.distinct === undefined ? undefined : [args.distinct].flat();
    return safeInteger(
      (
        await this.execute({
          kind: "count",
          table: t,
          where: visibleWhere(args.where, args.deleted),
          distinct,
        })
      ).rows[0].n,
    );
  }
  async find(t: Table, args: any = {}): Promise<any[]> {
    if (Number.isSafeInteger(args?.take) && args.take < 0) {
      // Backward page: read forward in the mirrored order, then restore the requested order.
      if (args.distinct !== undefined) {
        fail("Negative take cannot be combined with distinct");
      }
      const mirror: Record<string, string> = {
        asc: "desc",
        desc: "asc",
        first: "last",
        last: "first",
      };
      const flip = (v: any): any => {
        if (typeof v === "string") {
          return mirror[v] ?? v;
        }
        if (Array.isArray(v)) {
          return v.map(flip);
        }
        if (v && typeof v === "object") {
          return Object.fromEntries(
            Object.entries(v).map(([k, x]) => {
              return [k, flip(x)];
            }),
          );
        }
        return v;
      };
      const orderBy = [args.orderBy ?? []].flat();
      for (const key of internalPrimaryKey(t)) {
        if (
          !orderBy.some((item: any) => {
            return item && Object.hasOwn(item, key);
          })
        ) {
          orderBy.push({ [key]: "asc" });
        }
      }
      return (await this.find(t, { ...args, take: -args.take, orderBy: flip(orderBy) })).reverse();
    }
    this.validate(t, args);
    let query = args;
    if (args.cursor !== undefined) {
      for (const item of [args.orderBy ?? []].flat()) {
        for (const field of Object.keys(item)) {
          if (!t.columns[field]) {
            fail("cursor cannot be combined with relation orderBy");
          }
        }
      }
      const anchor = await this.lookup(t, args.cursor, args.deleted);
      if (!anchor) {
        return [];
      }
      const order: any[] = [];
      for (const item of [args.orderBy ?? []].flat()) {
        for (const [field, value] of Object.entries(item)) {
          const { sort, nulls } = sortOrder(value);
          order.push([field, sort, nullsFirst(sort, nulls)]);
        }
      }
      for (const key of internalPrimaryKey(t)) {
        if (
          !order.some(([field]) => {
            return field === key;
          })
        ) {
          order.push([key, "asc", true]);
        }
      }
      const prefix: any[] = [];
      const branches: any[] = [];
      // Rows after the anchor: beyond its value, then NULLs when they sort last.
      for (const [field, direction, nullsFirst] of order) {
        const value = anchor[field];
        const beyond = { [field]: { [direction === "asc" ? "gt" : "lt"]: value } };
        let comparison: any;
        if (value === null) {
          comparison = nullsFirst ? { [field]: { not: null } } : { OR: [] };
        } else {
          comparison = !nullsFirst && t.columns[field].nullable ? { OR: [beyond, { [field]: null }] } : beyond;
        }
        branches.push({ AND: [...prefix, comparison] });
        prefix.push({ [field]: value });
      }
      branches.push({ AND: prefix });
      query = { ...args, where: { AND: [args.where ?? {}, { OR: branches }] } };
    }
    const raw = (await this.execute({ kind: "select", table: t, args: query })).rows;
    return this.project(t, this.decodeRows(t, raw), args);
  }
  decodeRows(t: Table, rows: any[]): any[] {
    if (!rows.length) {
      return [];
    }
    const selected = {
      ...t,
      columns: Object.fromEntries(
        Object.entries(t.columns).filter(([name]) => {
          return Object.hasOwn(rows[0], name);
        }),
      ),
    };
    return rows.map((row) => {
      return this.adapter.dialect.decode(selected, row);
    });
  }
  /** The row of a unique key, or undefined when there is none. */
  async lookup(t: Table, where: any, deleted: "exclude" | "include" | "only" = "exclude") {
    this.unique(t, where);
    const row = (await this.execute({ kind: "select", table: t, args: { where, deleted }, unique: true })).rows[0];
    return row && this.adapter.dialect.decode(t, row);
  }
  async locate(t: Table, where: any, deleted?: "exclude" | "include" | "only") {
    const row = await this.lookup(t, where, deleted);
    if (!row) {
      throw new OrmError("NOT_FOUND", `${t.name} not found`);
    }
    return row;
  }
  /** Locates a record to link to; a soft-deleted match raises SOFT_DELETED_REFERENCE rather than NOT_FOUND. */
  async locateReference(t: Table, where: any) {
    try {
      return await this.locate(t, where);
    } catch (error) {
      if (
        t.softDelete &&
        error instanceof OrmError &&
        error.code === "NOT_FOUND" &&
        (
          await this.execute({
            kind: "select",
            table: t,
            args: { where, deleted: "only" },
            unique: true,
          })
        ).rows.length
      ) {
        throw new OrmError("SOFT_DELETED_REFERENCE", "Cannot reference a soft-deleted record");
      }
      throw error;
    }
  }
  /** Distinct non-null parent keys of a relation, in batches that fit one IN list. */
  parentKeys(t: Table, r: Relation, rows: any[]): any[][] {
    const keys = [
      ...new Map(
        rows
          .filter((row) => {
            return row[r.source] !== null;
          })
          .map((row) => {
            return [this.adapter.dialect.groupKey(t.columns[r.source], row[r.source]), row[r.source]];
          }),
      ).values(),
    ];
    const batches: any[][] = [];
    for (let start = 0; start < keys.length; start += 200) {
      batches.push(keys.slice(start, start + 200));
    }
    return batches;
  }
  async project(t: Table, rows: any[], args: any): Promise<any[]> {
    const d = this.adapter.dialect;
    const omit = internalOmitted(t, args);
    // Active rows: every projected row shares the table's method prototype. The underlying query
    // already selects the primary key columns (existing compiler behavior — the SQL compiler is
    // unchanged), so rows whose own projection lacks them get the fetched values reattached here
    // as non-enumerable own properties — invisible to equals, JSON, spreads and Object.keys.
    // Distinct queries skip the shadow: deduplication has already happened, and a projection
    // without the key leaves the row methods to raise RECORD_NO_PRIMARY_KEY.
    const proto = this.rowPrototypes?.[t.name];
    const keys = proto && args.distinct === undefined ? internalPrimaryKey(t) : [];
    // Precompute the shared selected keys once; use one shallow copy per row without entries/filter/map intermediates.
    const selectedKeys = args.select ? Object.keys(args.select).filter((k) => args.select[k] && t.columns[k]) : undefined;
    const output = rows.map((row) => {
      let projected: Record<string, any>;
      if (selectedKeys) {
        projected = {};
        for (const key of selectedKeys) {
          projected[key] = row[key];
        }
      } else {
        projected = Object.fromEntries(
          Object.entries(row).filter(([key]) => {
            return key !== "__orm_distinct_rank" && !omit?.[key];
          }),
        );
      }
      if (proto) {
        for (const key of keys) {
          if (!Object.hasOwn(projected, key)) {
            const value = row[key];
            if (value !== undefined) {
              Object.defineProperty(projected, key, { value, writable: true, enumerable: false, configurable: true });
            }
          }
        }
        Object.setPrototypeOf(projected, proto);
      }
      return projected;
    });
    for (const [name, option] of Object.entries(args.select ?? args.include ?? {})) {
      if (name === "_count") {
        if (option === false) {
          continue;
        }
        const selection =
          option === true
            ? Object.fromEntries(
                Object.values(t.relations)
                  .filter((r) => {
                    return r.many;
                  })
                  .map((r) => {
                    return [r.name, true];
                  }),
              )
            : (option as any).select;
        for (const result of output) {
          result._count = {};
        }
        for (const [field, filter] of Object.entries(selection)) {
          if (filter === false) {
            continue;
          }
          const relation = t.relations[field];
          const target = this.schema.tables[relation.target];
          const counts = new Map<string, number>();
          for (const keys of this.parentKeys(t, relation, rows)) {
            const raw = (await this.execute({ kind: "relation-count", table: target, source: t, relation, keys, args: filter === true ? {} : filter })).rows;
            for (const result of raw) {
              counts.set(d.groupKey(t.columns[relation.source], d.decodeValue?.(t.columns[relation.source], result.__orm_parent) ?? result.__orm_parent), safeInteger(result.__orm_count));
            }
          }
          rows.forEach((row, i) => {
            return (output[i]._count[field] = counts.get(d.groupKey(t.columns[relation.source], row[relation.source])) ?? 0);
          });
        }
        continue;
      }
      const r = t.relations[name];
      if (!r || option === false) {
        continue;
      }
      if (r.polymorphic && r.owner) {
        throw new OrmError("POLYMORPHIC_INCLUDE", `Polymorphic relation ${t.name}.${name} does not support include or select`);
      }
      const sub = option === true ? {} : (option as any);
      const target = this.schema.tables[r.target];
      const groups = new Map<string, any[]>();
      for (const keys of this.parentKeys(t, r, rows)) {
        const raw = (await this.execute({ kind: "related", table: target, source: t, relation: r, keys, args: sub })).rows;
        const nested = await this.project(target, this.decodeRows(target, raw), sub);
        raw.forEach((row, i) => {
          const key = d.groupKey(t.columns[r.source], d.decodeValue?.(t.columns[r.source], row.__orm_parent) ?? row.__orm_parent);
          const items = groups.get(key) ?? [];
          items.push(nested[i]);
          groups.set(key, items);
        });
      }
      rows.forEach((row, i) => {
        const values = row[r.source] === null ? [] : (groups.get(d.groupKey(t.columns[r.source], row[r.source])) ?? []);
        if (!r.many && (values.length > 1 || (!r.nullable && !values.length))) {
          throw new OrmError(!values.length && target.softDelete ? "SOFT_DELETED_RELATION" : "RELATION_INTEGRITY", `Invalid ${t.name}.${name}`);
        }
        output[i][name] = r.many ? values : (values[0] ?? null);
      });
    }
    for (const [name, field] of Object.entries(t.virtuals ?? {})) {
      if (args.select ? !args.select[name] : omit?.[name]) {
        continue;
      }
      rows.forEach((row, i) => {
        const dependencies = Object.freeze(
          Object.fromEntries(
            field.needs.map((key) => {
              return [key, row[key]];
            }),
          ),
        );
        const input = new Proxy(dependencies, {
          get(target, key) {
            if (typeof key === "string" && !Object.hasOwn(target, key)) {
              fail("Undeclared virtual dependency " + key);
            }
            return Reflect.get(target, key);
          },
        });
        const value = field.compute(input);
        if (value && typeof (value as any).then === "function") {
          Promise.resolve(value).catch(() => {});
          fail("Virtual fields must compute synchronously");
        }
        output[i][name] = value;
      });
    }
    return output;
  }
  async checkReferences(t: Table, row: any, changed?: Record<string, unknown>): Promise<void> {
    for (const relation of Object.values(t.relations)) {
      // Polymorphic owners have neither a fixed target table nor soft-delete reference checks.
      if (relation.polymorphic) {
        continue;
      }
      const target = this.schema.tables[relation.target];
      if (!relation.owner || relation.many || !target.softDelete || row[relation.source] === null || (changed && !Object.hasOwn(changed, relation.source))) {
        continue;
      }
      if (!(await this.lookup(target, { [relation.foreign]: row[relation.source] }))) {
        throw new OrmError("SOFT_DELETED_REFERENCE", "Cannot reference a soft-deleted record");
      }
    }
  }
  defaults(t: Table, values: Record<string, any>): void {
    for (const c of Object.values(t.columns)) {
      if (values[c.name] === undefined) {
        if (c.default && typeof c.default === "object" && c.default.fn === "now") {
          // Keep this as a Date: the write path encodes it once, so offsets are converted only once.
          values[c.name] = new Date();
        } else if (c.default && typeof c.default === "object" && c.default.fn === "uuid") {
          values[c.name] = randomUUID();
        } else if (c.updatedAt) {
          values[c.name] = new Date();
        } else if (!this.adapter.capabilities.returning && internalPrimaryKey(t).includes(c.name) && c.default !== undefined) {
          values[c.name] = typeof c.default === "object" ? new Date() : c.default;
        } else if (!c.auto && c.default === undefined) {
          fail(`Missing required ${c.name}`);
        }
      }
    }
  }
  async create(t: Table, data: any, depth = 0): Promise<any> {
    if (depth > 8) {
      fail("Maximum write depth is 8");
    }
    checkObject(data, "data");
    const values: any = {};
    const deferred: [Relation, any][] = [];
    for (const [k, v] of Object.entries(data)) {
      if (t.columns[k]) {
        if (k === t.softDelete && v !== null && v !== undefined) {
          fail("New records must not be soft deleted");
        }
        if (t.columns[k].auto) {
          fail(`Cannot assign generated ${k}`);
        }
        if (v !== undefined) {
          values[k] = v;
        }
        continue;
      }
      const r = t.relations[k];
      if (!r) {
        fail(`Unknown field ${k}`);
      }
      if (r.polymorphic && r.owner) {
        fail("Polymorphic relations do not support nested writes");
      }
      checkObject(v, "relation write");
      const ops = Object.keys(v as object);
      const allowed = r.polymorphic ? ["create"] : ["create", "connect", "connectOrCreate"];
      if (r.many && !r.junction) {
        allowed.push("createMany");
      }
      if (
        !ops.length ||
        ops.some((op) => {
          return !allowed.includes(op);
        }) ||
        (!r.many && ops.length !== 1)
      ) {
        fail(r.many ? `Nested create accepts ${allowed.join(", ")}` : "Use one create, connect or connectOrCreate");
      }
      if (r.owner && !r.many) {
        if (Object.hasOwn(data, r.source)) {
          fail(`Cannot supply both ${k} and ${r.source}`);
        }
        const target = this.schema.tables[r.target];
        const input = (v as any)[ops[0]];
        let row;
        if (ops[0] === "create") {
          row = await this.create(target, input, depth + 1);
        } else if (ops[0] === "connect") {
          row = await this.locateReference(target, input);
        } else {
          row = await this.connectOrCreate(target, input, depth);
        }
        values[r.source] = row[r.foreign];
      } else {
        deferred.push([r, v]);
      }
    }
    this.defaults(t, values);
    const inserted = await this.execute({ kind: "insert", table: t, data: values });
    let row;
    if (this.adapter.capabilities.returning) {
      row = this.adapter.dialect.decode(t, inserted.rows[0]);
    } else {
      row = await this.locate(t, insertedKey(t, inserted.insertId, values));
    }
    await this.checkReferences(t, row);
    for (const [r, ops] of deferred) {
      const target = this.schema.tables[r.target];
      const items = (value: any) => {
        return Array.isArray(value) ? value : [value];
      };
      if (!r.many) {
        for (const op of ["create", "connect", "connectOrCreate"]) {
          if (Array.isArray(ops[op])) {
            fail("Single relation takes one record");
          }
        }
      }
      // Targets already linked by this create; repeating one in connect is a no-op, as in update.
      const linkedKeys = new Set<unknown>();
      const link = async (linked: any) => {
        if (r.junction) {
          if (linkedKeys.has(linked[r.foreign])) {
            return;
          }
          linkedKeys.add(linked[r.foreign]);
          await this.execute({
            kind: "insert",
            table: junctionTable(t, target, r),
            data: { [r.junctionSource!]: row[r.source], [r.junctionTarget!]: linked[r.foreign] },
          });
          return;
        }
        if (linked[r.foreign] !== null && linked[r.foreign] !== row[r.source]) {
          fail("Cannot reparent via inverse connect");
        }
        await this.update(target, keyOf(target, linked), { [r.foreign]: row[r.source] });
      };
      const create = async (item: any) => {
        if (r.junction) {
          return link(await this.create(target, item, depth + 1));
        }
        checkObject(item, "nested create");
        if (
          Object.entries(target.relations).some(([k, x]) => {
            return x.owner && !x.many && x.source === r.foreign && Object.hasOwn(item, k);
          })
        ) {
          fail("Nested create cannot override parent");
        }
        await this.create(target, childOf(r, row, item), depth + 1);
      };
      if (ops.create !== undefined) {
        for (const item of items(ops.create)) {
          await create(item);
        }
      }
      if (ops.connect !== undefined) {
        for (const item of items(ops.connect)) {
          await link(await this.locateReference(target, item));
        }
      }
      if (ops.connectOrCreate !== undefined) {
        for (const item of items(ops.connectOrCreate)) {
          const existing = await this.find1(target, item);
          if (existing) {
            await link(existing);
          } else {
            await create(item.create);
          }
        }
      }
      if (ops.createMany !== undefined) {
        await createChildren(this, target, r, row, ops.createMany);
      }
    }
    return row;
  }
  /** Locates the `where` of a `{ where, create }` input, or undefined when it does not exist. */
  async find1(t: Table, input: any): Promise<any> {
    checkObject(input, "connectOrCreate");
    if (
      Object.keys(input).some((k) => {
        return !["where", "create"].includes(k);
      }) ||
      !input.create
    ) {
      fail("connectOrCreate requires where and create");
    }
    return this.lookup(t, input.where);
  }
  async connectOrCreate(t: Table, input: any, depth: number): Promise<any> {
    return (await this.find1(t, input)) ?? this.create(t, input.create, depth + 1);
  }
  async upsert(t: Table, where: any, create: any, update: any): Promise<any> {
    this.unique(t, where);
    checkObject(create, "create");
    checkObject(update, "update");
    const referencePolicy = Object.values(t.relations).some((r) => {
      return r.owner && !r.many && !r.polymorphic && this.schema.tables[r.target].softDelete;
    });
    if (
      !t.softDelete &&
      !referencePolicy &&
      Object.keys(create).every((k) => {
        return !!t.columns[k];
      }) &&
      Object.keys(update).every((k) => {
        return !!t.columns[k];
      }) &&
      Object.entries(where).every(([k, v]) => {
        return v !== null && v !== undefined && create[k] === v;
      })
    ) {
      const values = { ...create };
      for (const key of Object.keys(values)) {
        if (t.columns[key].auto) {
          fail("Cannot assign generated " + key);
        }
        if (values[key] === undefined) {
          delete values[key];
        }
      }
      this.defaults(t, values);
      const node = {
        kind: "upsert" as const,
        table: t,
        data: values,
        update: this.updateValues(t, update),
        conflict: Object.keys(where),
      };
      if (this.adapter.capabilities.returning) {
        return this.adapter.dialect.decode(t, (await this.execute(node)).rows[0]);
      }
      // Some dialects react to any unique key on upsert, so the statement is only used when the
      // inserted row can collide on nothing but the key named in where.
      const target = [...node.conflict].sort().join();
      const seen = new Set<string>();
      const collisions = [
        internalPrimaryKey(t),
        ...Object.values(t.columns)
          .filter((c) => {
            return c.unique;
          })
          .map((c) => {
            return [c.name];
          }),
        ...t.unique,
      ].filter((key) => {
        const id = [...key].sort().join();
        if (seen.has(id)) {
          return false;
        }
        seen.add(id);
        return key.every((k) => {
          return values[k] !== undefined && values[k] !== null;
        });
      });
      // The row is read back by where, so the update must leave that key unchanged.
      if (
        collisions.length === 1 &&
        [...collisions[0]].sort().join() === target &&
        node.conflict.every((k) => {
          return !Object.hasOwn(node.update, k);
        })
      ) {
        await this.execute(node);
        return this.locate(t, where);
      }
    }
    return (await this.lookup(t, where)) ? this.update(t, where, update) : this.create(t, create);
  }
  async update(t: Table, where: any, data: any, depth = 0): Promise<any> {
    if (depth > 8) {
      fail("Maximum write depth is 8");
    }
    checkObject(data, "data");
    const scalar: any = {};
    const relations: [Relation, any][] = [];
    for (const [name, value] of Object.entries(data)) {
      const relation = t.relations[name];
      if (relation) {
        if (value === undefined) {
          continue;
        }
        if (relation.owner && Object.hasOwn(data, relation.source)) {
          fail("Cannot update relation and foreign key together");
        }
        relations.push([relation, value]);
      } else {
        scalar[name] = value;
      }
    }
    const values = this.updateValues(t, scalar);
    const old = await this.locate(t, where);
    let updated = old;
    if (Object.keys(values).length) {
      const result = await this.execute({ kind: "update", table: t, where: keyOf(t, old), data: values });
      if (this.adapter.capabilities.returning && !result.rows[0]) {
        throw new OrmError("NOT_FOUND", t.name + " not found");
      }
      updated = this.adapter.capabilities.returning ? this.adapter.dialect.decode(t, result.rows[0]) : await this.locate(t, keyOf(t, old));
      await this.checkReferences(t, updated, scalar);
    }
    for (const [relation, operations] of relations) {
      await relationUpdate(this, t, old, relation, operations, depth);
    }
    return relations.length ? this.locate(t, keyOf(t, old)) : updated;
  }
}
