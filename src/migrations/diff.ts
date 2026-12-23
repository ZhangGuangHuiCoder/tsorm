import type { Connection, MigrationProvider } from "./provider.js";
import { internalHistoryTable } from "../schema/model.js";

// ─── Database introspection ────────────────────────────────────────────────
/**
 * Migrate 比较时所用的数据库物理结构。
 * Physical structure of one database, as Migrate compares it.
 */
export interface DbColumn {
  name: string;
  /** Normalized type text as the database reports it. */
  type: string;
  nullable: boolean;
  default: string | null;
  auto: boolean;
  /** Full column definition used when rendering DDL. */
  definition: string;
  /** Column comment, when the database stores one. */
  comment?: string;
}
interface DbConstraint {
  name: string;
  columns: string[];
  /** Canonical definition used both for comparison and rendering. */
  definition: string;
}
export interface DbIndex extends DbConstraint {
  unique: boolean;
}
interface DbForeignKey extends DbConstraint {
  table: string;
  references: string[];
}
interface DbCheck {
  name: string;
  column?: string;
  expression: string;
}
export interface DbTable {
  name: string;
  columns: DbColumn[];
  primaryKey?: DbConstraint;
  /** Unique constraints that are not standalone indexes. */
  uniques: DbConstraint[];
  indexes: DbIndex[];
  checks: DbCheck[];
  foreignKeys: DbForeignKey[];
  /** Full CREATE TABLE text as the provider captures it. */
  definition: string;
  /** Table comment, when the database stores one. */
  comment?: string;
}
export interface DbModel {
  provider: MigrationProvider;
  tables: Record<string, DbTable>;
}

/**
 * 此连接的迁移记录所在的历史表。
 * The history table this connection's migrations are recorded in.
 */
export const historyTable = (conn: Connection): string => {
  return conn.datasource.historyTable ?? internalHistoryTable;
};

export function introspect(conn: Connection): Promise<DbModel> {
  return conn.provider.introspect(conn);
}

/** 判断字符是否开启 SQL 引号（字符串字面量或带引号标识符）。 */
const opensQuote = (ch: string) => {
  return ch === "'" || ch === '"' || ch === "`" || ch === "[";
};

/**
 * 返回从 `open` 处引号开始的整段引号文本之后的索引；成对引号视为转义。
 * Returns the index just past the quoted token starting at `open`; doubled quotes are escapes.
 */
function quoteEnd(text: string, open: number): number {
  const close = text[open] === "[" ? "]" : text[open];
  for (let i = open + 1; i < text.length; i++) {
    if (text[i] === close) {
      if (text[i + 1] !== close) {
        return i + 1;
      }
      i++;
    }
  }
  return text.length;
}

/**
 * 在顶层分隔符处拆分 SQL，同时正确处理引号与括号。
 * Splits SQL at top-level separators, honouring quotes and parentheses.
 */
export function splitTopLevel(text: string, separator = ","): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (opensQuote(ch)) {
      i = quoteEnd(text, i) - 1;
    } else if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      depth--;
    } else if (ch === separator && depth === 0) {
      parts.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(text.slice(start).trim());
  return parts.filter(Boolean);
}

/**
 * 返回从 `open` 开始的平衡括号文本，包含括号。
 * Returns the balanced parenthesized text starting at `open`, including the parentheses.
 */
export function balanced(text: string, open: number): string {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (opensQuote(ch)) {
      i = quoteEnd(text, i) - 1;
    } else if (ch === "(") {
      depth++;
    } else if (ch === ")" && --depth === 0) {
      return text.slice(open, i + 1);
    }
  }
  return text.slice(open);
}

export const unquote = (name: string) => {
  const first = name[0];
  if (first === '"' || first === "`") {
    return name.slice(1, -1).replaceAll(first + first, first);
  }
  if (first === "[") {
    return name.slice(1, -1);
  }
  return name;
};
export const leadingIdentifier = (text: string) => {
  return /^("(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|[^\s(]+)/.exec(text)![1];
};
/**
 * 规范化 SQL 空白，不更改带引号的字面量或标识符。
 * Normalize SQL whitespace without changing quoted literals or identifiers.
 */
export function squash(text: string): string {
  let result = "";
  let space = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (opensQuote(ch)) {
      const end = quoteEnd(text, i);
      if (space && result) {
        result += " ";
      }
      space = false;
      result += text.slice(i, end);
      i = end - 1;
    } else if (/\s/.test(ch)) {
      space = true;
    } else {
      if (space && result) {
        result += " ";
      }
      space = false;
      result += ch;
    }
  }
  return result;
}

/**
 * 提取单列定义或表约束中深度为 0 的 CHECK 表达式。
 * CHECK expressions inside one column definition or table constraint, at depth 0.
 */
export function checksIn(item: string): string[] {
  const found: string[] = [];
  let depth = 0;
  for (let i = 0; i < item.length; i++) {
    const ch = item[i];
    if (opensQuote(ch)) {
      i = quoteEnd(item, i) - 1;
    } else if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      depth--;
    } else if (depth === 0 && (ch === "c" || ch === "C") && !/\w/.test(item[i - 1] ?? "") && /^check\s*\(/i.test(item.slice(i))) {
      // 仅在可能的 CHECK 起始字符处做关键字匹配，避免逐字符截取整段文本。
      const open = item.indexOf("(", i);
      const expression = balanced(item, open);
      found.push(squash(expression));
      i = open + expression.length - 1;
    }
  }
  return found;
}

/**
 * 当数据库包含除迁移历史表和忽略表之外的任何表时返回 true。
 * True when the database holds any table besides the migration history and the ignored ones.
 */
export async function hasTables(conn: Connection): Promise<boolean> {
  return Object.keys((await introspect(conn)).tables).length > 0;
}

// ─── Schema diff ───────────────────────────────────────────────────────────

/** A step whose safety depends on the data currently stored. */
type RiskCheck =
  | { kind: "dropTable"; table: string }
  | { kind: "dropColumn"; table: string; column: string }
  | { kind: "alterType"; table: string; column: string; from: string; to: string }
  | { kind: "addRequired"; table: string; column: string }
  | { kind: "makeRequired"; table: string; column: string }
  | { kind: "addUnique"; table: string; columns: string[] };

export interface SchemaDiff {
  empty: boolean;
  /** Migration script; an empty string when nothing changed. */
  sql: string;
  /** Human-readable summary of the changes. */
  summary: string;
  risks: RiskCheck[];
}

interface ColumnChange {
  from: DbColumn;
  to: DbColumn;
  changes: string[];
}
export interface TableChange {
  name: string;
  from: DbTable;
  to: DbTable;
  addedColumns: DbColumn[];
  droppedColumns: DbColumn[];
  alteredColumns: ColumnChange[];
  primaryKey: boolean;
  /** True when the table comment changed. */
  comment: boolean;
  addedUniques: DbConstraint[];
  droppedUniques: DbConstraint[];
  addedIndexes: DbIndex[];
  droppedIndexes: DbIndex[];
  addedChecks: DbCheck[];
  droppedChecks: DbCheck[];
  addedForeignKeys: DbForeignKey[];
  droppedForeignKeys: DbForeignKey[];
}

const uniqueKey = (u: DbConstraint) => {
  return u.columns.join("\0");
};
const checkKey = (c: DbCheck) => {
  return (c.column ?? "") + "\0" + c.expression;
};
const fkKey = (f: DbForeignKey) => {
  return [f.columns.join(","), f.table, f.references.join(","), f.definition.replace(/^CONSTRAINT `(?:[^`]|``)*` /, "")].join("\0");
};

function compare<T>(from: T[], to: T[], key: (item: T) => string) {
  const before = new Set(from.map(key));
  const after = new Set(to.map(key));
  return {
    added: to.filter((item) => {
      return !before.has(key(item));
    }),
    dropped: from.filter((item) => {
      return !after.has(key(item));
    }),
  };
}

function tableChange(provider: MigrationProvider, from: DbTable, to: DbTable): TableChange | undefined {
  const columns = compare(from.columns, to.columns, (c) => {
    return c.name;
  });
  const fromColumns = new Map(
    from.columns.map((c) => {
      return [c.name, c] as const;
    }),
  );
  const alteredColumns: ColumnChange[] = [];
  for (const b of to.columns) {
    const a = fromColumns.get(b.name);
    if (!a) {
      continue;
    }
    const changes = provider.columnChanges(a, b);
    if (changes.length) {
      alteredColumns.push({ from: a, to: b, changes });
    }
  }
  const uniques = compare(from.uniques, to.uniques, uniqueKey);
  const indexes = compare(from.indexes, to.indexes, (i) => {
    return provider.indexKey(i);
  });
  const checks = compare(from.checks, to.checks, checkKey);
  const fks = compare(from.foreignKeys, to.foreignKeys, fkKey);
  const change: TableChange = {
    name: to.name,
    from,
    to,
    addedColumns: columns.added,
    droppedColumns: columns.dropped,
    alteredColumns,
    primaryKey: (from.primaryKey?.columns.join("\0") ?? "") !== (to.primaryKey?.columns.join("\0") ?? ""),
    comment: (from.comment ?? "") !== (to.comment ?? ""),
    addedUniques: uniques.added,
    droppedUniques: uniques.dropped,
    addedIndexes: indexes.added,
    droppedIndexes: indexes.dropped,
    addedChecks: checks.added,
    droppedChecks: checks.dropped,
    addedForeignKeys: fks.added,
    droppedForeignKeys: fks.dropped,
  };
  const changed =
    change.primaryKey ||
    change.comment ||
    alteredColumns.length ||
    [columns, uniques, indexes, checks, fks].some((c) => {
      return c.added.length || c.dropped.length;
    });
  return changed ? change : undefined;
}

export function diffModels(from: DbModel, to: DbModel): SchemaDiff {
  const provider = to.provider;
  const fromNames = new Set(Object.keys(from.tables));
  const toNames = new Set(Object.keys(to.tables));
  const created = Object.values(to.tables).filter((t) => {
    return !fromNames.has(t.name);
  });
  const dropped = Object.values(from.tables).filter((t) => {
    return !toNames.has(t.name);
  });
  const changed: TableChange[] = [];
  for (const t of Object.values(to.tables)) {
    if (!fromNames.has(t.name)) {
      continue;
    }
    const change = tableChange(provider, from.tables[t.name], t);
    if (change) {
      changed.push(change);
    }
  }
  if (!created.length && !dropped.length && !changed.length) {
    return { empty: true, sql: "", summary: "No difference detected.", risks: [] };
  }
  const risks = riskChecks(dropped, changed);
  const sql = provider
    .renderDiff(created, dropped, changed)
    .map(([comment, statements]) => {
      return `-- ${comment}\n${statements.join("\n")}`;
    })
    .join("\n\n");
  return { empty: false, sql: sql + "\n", summary: summarize(created, dropped, changed), risks };
}

interface ParsedSqlType {
  base: string;
  /** 括号内原始参数文本，用于区分无法数值化的参数（如 enum 字面量）。 */
  params: string;
  args: number[];
  unsigned: boolean;
}

const typeAliases: Record<string, string> = {
  "character varying": "varchar",
  "char varying": "varchar",
  character: "char",
  "double precision": "double",
  integer: "int",
  int4: "int",
  int2: "smallint",
  int8: "bigint",
  numeric: "decimal",
  real: "float",
  float4: "float",
  float8: "double",
  bool: "boolean",
};

const integerRanks: Record<string, number> = {
  tinyint: 1,
  smallint: 2,
  mediumint: 3,
  int: 4,
  bigint: 5,
};

/** 省略长度参数时的默认长度；二进制族同为字节，字符族按最宽 4 字节估算。 */
const lengthDefaults: Record<string, number> = {
  char: 1,
  binary: 1,
  varchar: Infinity,
  varbinary: Infinity,
};

/** 文本族字节容量，顺序即扩容方向；`text` 类型按此类容量参与扩容判断。 */
const textCapacities: Record<string, number> = {
  tinytext: 255,
  text: 65535,
  mediumtext: 16777215,
  longtext: Infinity,
};

/** 二进制族字节容量，顺序即扩容方向。 */
const blobCapacities: Record<string, number> = {
  tinyblob: 255,
  blob: 65535,
  mediumblob: 16777215,
  longblob: Infinity,
};

const temporalBases = new Set(["datetime", "timestamp", "timestamptz", "time", "timetz"]);

/** 仅在自有属性存在时取值，避免命中 Object 原型成员。 */
function lookup<T>(table: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

function parseSqlType(text: string): ParsedSqlType {
  const trimmed = text.trim();
  const paren = /\(([^)]*)\)/.exec(trimmed);
  const params = paren ? paren[1].trim() : "";
  const args = paren
    ? params
        .split(",")
        .map((part) => Number(part.trim()))
        .filter((n) => Number.isFinite(n))
    : [];
  let base = trimmed.toLowerCase().replace(/\s+/g, " ");
  base = base.replace(/\([^)]*\)/g, " ").replace(/\s+/g, " ").trim();
  const unsigned = /\b(?:unsigned|zerofill)\b/.test(base);
  base = base.replace(/\b(?:unsigned|signed|zerofill)\b/g, " ").replace(/\s+/g, " ").trim();
  const temporal = /^(timestamp|time)\s+with(out)?\s+time\s+zone$/.exec(base);
  if (temporal) {
    base = temporal[1] + (temporal[2] ? "" : "tz");
  }
  return { base: lookup(typeAliases, base) ?? base, params, args, unsigned };
}

/**
 * 判断类型变更是否为安全扩容（不会丢失既有数据）。
 * True when changing from one column type to another only widens the value range.
 */
export function isTypeWidening(from: string, to: string): boolean {
  const a = parseSqlType(from);
  const b = parseSqlType(to);
  if (a.base === b.base && a.unsigned === b.unsigned && a.params === b.params) {
    return true;
  }
  if (a.base === b.base) {
    if (a.unsigned !== b.unsigned) {
      return false;
    }
    const defaultLength = lookup(lengthDefaults, a.base);
    if (defaultLength !== undefined) {
      return (b.args[0] ?? defaultLength) >= (a.args[0] ?? defaultLength);
    }
    if (a.base === "decimal") {
      // 省略精度的默认值因方言而异（可能是固定精度，也可能是任意精度），无法证明是扩容。
      if (!a.args.length || !b.args.length) {
        return false;
      }
      const aScale = a.args[1] ?? 0;
      const bScale = b.args[1] ?? 0;
      return b.args[0] - bScale >= a.args[0] - aScale && bScale >= aScale;
    }
    if (temporalBases.has(a.base)) {
      return (b.args[0] ?? 0) >= (a.args[0] ?? 0);
    }
    // 整数显示宽度不改变取值范围。
    return lookup(integerRanks, a.base) !== undefined;
  }
  const aInt = lookup(integerRanks, a.base);
  const bInt = lookup(integerRanks, b.base);
  if (aInt !== undefined && bInt !== undefined) {
    return bInt > aInt && (a.unsigned || !b.unsigned);
  }
  if (a.base === "float" && b.base === "double") {
    return a.unsigned || !b.unsigned;
  }
  const defaults = lengthDefaults[a.base];
  if (a.base === "char" && b.base === "varchar") {
    return (b.args[0] ?? Infinity) >= (a.args[0] ?? defaults);
  }
  const text = lookup(textCapacities, b.base);
  if ((a.base === "char" || a.base === "varchar") && text !== undefined) {
    return (a.args[0] ?? defaults) * 4 <= text;
  }
  const aText = lookup(textCapacities, a.base);
  if (aText !== undefined && text !== undefined) {
    return text > aText;
  }
  const blob = lookup(blobCapacities, b.base);
  if ((a.base === "binary" || a.base === "varbinary") && blob !== undefined) {
    return (a.args[0] ?? defaults) <= blob;
  }
  const aBlob = lookup(blobCapacities, a.base);
  if (aBlob !== undefined && blob !== undefined) {
    return blob > aBlob;
  }
  return false;
}

function riskChecks(dropped: DbTable[], changed: TableChange[]): RiskCheck[] {
  const risks: RiskCheck[] = dropped.map((t) => {
    return { kind: "dropTable", table: t.name };
  });
  for (const c of changed) {
    for (const col of c.droppedColumns) {
      risks.push({ kind: "dropColumn", table: c.name, column: col.name });
    }
    for (const col of c.addedColumns) {
      if (!col.nullable && col.default === null && !col.auto) {
        risks.push({ kind: "addRequired", table: c.name, column: col.name });
      }
    }
    for (const { from, to, changes } of c.alteredColumns) {
      if (changes.includes("type") && !isTypeWidening(from.type, to.type)) {
        risks.push({
          kind: "alterType",
          table: c.name,
          column: to.name,
          from: from.type,
          to: to.type,
        });
      }
      if (from.nullable && !to.nullable) {
        risks.push({ kind: "makeRequired", table: c.name, column: to.name });
      }
    }
    for (const u of [
      ...c.addedUniques,
      ...c.addedIndexes.filter((i) => {
        return i.unique;
      }),
    ]) {
      risks.push({ kind: "addUnique", table: c.name, columns: u.columns });
    }
  }
  return risks;
}

export function summarize(created: readonly { name: string }[], dropped: readonly { name: string }[], changed: TableChange[]): string {
  const out: string[] = [];
  if (created.length) {
    out.push(
      "[+] Added tables\n" +
        created
          .map((t) => {
            return `  - ${t.name}`;
          })
          .join("\n"),
    );
  }
  if (dropped.length) {
    out.push(
      "[-] Removed tables\n" +
        dropped
          .map((t) => {
            return `  - ${t.name}`;
          })
          .join("\n"),
    );
  }
  const cols = (c: string[]) => {
    return "(" + c.join(", ") + ")";
  };
  for (const c of changed) {
    const lines = [`[*] Changed the \`${c.name}\` table`];
    for (const col of c.addedColumns) {
      lines.push(`  [+] Added column \`${col.name}\``);
    }
    for (const col of c.droppedColumns) {
      lines.push(`  [-] Removed column \`${col.name}\``);
    }
    for (const col of c.alteredColumns) {
      lines.push(`  [*] Altered column \`${col.to.name}\` (changed ${col.changes.join(", ")})`);
    }
    if (c.primaryKey) {
      lines.push("  [*] Changed the primary key");
    }
    if (c.comment) {
      lines.push("  [*] Changed the table comment");
    }
    for (const u of c.addedUniques) {
      lines.push(`  [+] Added unique constraint on columns ${cols(u.columns)}`);
    }
    for (const u of c.droppedUniques) {
      lines.push(`  [-] Removed unique constraint on columns ${cols(u.columns)}`);
    }
    for (const i of c.addedIndexes) {
      lines.push(`  [+] Added ${i.unique ? "unique " : ""}index on columns ${cols(i.columns)}`);
    }
    for (const i of c.droppedIndexes) {
      lines.push(`  [-] Removed ${i.unique ? "unique " : ""}index on columns ${cols(i.columns)}`);
    }
    for (const k of c.addedChecks) {
      lines.push(`  [+] Added check constraint ${k.expression}`);
    }
    for (const k of c.droppedChecks) {
      lines.push(`  [-] Removed check constraint ${k.expression}`);
    }
    for (const f of c.addedForeignKeys) {
      lines.push(`  [+] Added foreign key on columns ${cols(f.columns)}`);
    }
    for (const f of c.droppedForeignKeys) {
      lines.push(`  [-] Removed foreign key on columns ${cols(f.columns)}`);
    }
    out.push(lines.join("\n"));
  }
  return out.join("\n\n");
}

interface RiskReport {
  warnings: string[];
  unexecutable: string[];
}

/**
 * 针对迁移将运行的数据库评估数据相关风险。
 * Evaluates data-dependent risks against the database the migration will run on.
 */
export async function evaluateRisks(conn: Connection, risks: RiskCheck[]): Promise<RiskReport> {
  const q = conn.provider.quote;
  const report: RiskReport = { warnings: [], unexecutable: [] };
  const count = async (table: string, where = "") => {
    const [row] = await conn.query(`SELECT COUNT(*) AS n FROM ${q(table)}${where}`);
    return Number(row.n);
  };
  for (const r of risks) {
    if (r.kind === "dropTable") {
      const n = await count(r.table);
      if (n) {
        report.warnings.push(`You are about to drop the \`${r.table}\` table, which is not empty (${n} rows).`);
      }
    } else if (r.kind === "dropColumn") {
      const n = await count(r.table, ` WHERE ${q(r.column)} IS NOT NULL`);
      if (n) {
        report.warnings.push(`You are about to drop the column \`${r.column}\` on the \`${r.table}\` table, which still contains ${n} non-null values.`);
      }
    } else if (r.kind === "alterType") {
      const n = await count(r.table, ` WHERE ${q(r.column)} IS NOT NULL`);
      if (n) {
        report.warnings.push(`You are about to alter the column \`${r.column}\` on the \`${r.table}\` table, which contains ${n} non-null values. The data in that column will be cast from \`${r.from}\` to \`${r.to}\`.`);
      }
    } else if (r.kind === "addRequired") {
      const n = await count(r.table);
      if (n) {
        report.unexecutable.push(`Added the required column \`${r.column}\` to the \`${r.table}\` table without a default value. There are ${n} rows in this table, it is not possible to execute this step.`);
      }
    } else if (r.kind === "makeRequired") {
      const n = await count(r.table, ` WHERE ${q(r.column)} IS NULL`);
      if (n) {
        report.unexecutable.push(`Made the column \`${r.column}\` on table \`${r.table}\` required, but there are ${n} existing NULL values.`);
      }
    } else if (r.kind === "addUnique") {
      const n = await count(r.table);
      if (n) {
        report.warnings.push(`A unique constraint covering the columns \`[${r.columns.join(",")}]\` on the table \`${r.table}\` will be added. If there are existing duplicate values, this will fail.`);
      }
    }
  }
  return report;
}
