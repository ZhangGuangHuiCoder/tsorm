import type { RuntimeAdapter, Session } from "../../core/adapter.js";
import type { DialectImplementation } from "../../core/dialect.js";
import { OrmError } from "../../shared/errors.js";
import { bigintsAsText } from "../../shared/codec.js";

/**
 * SQLite 驱动细节：单连接传输（一条同步连接 + 语句缓存 + 串行租借），
 * 以及统一的连接初始化（WAL 模式 + PRAGMA）。
 * 只在本适配器内部使用，不从适配器入口导出。
 *
 * SQLite driver details: single-connection transport (one synchronous connection, statement
 * cache, and serialized leasing), plus unified connection initialization (WAL mode + PRAGMAs).
 * Internal to this adapter; not exported from its entry point.
 */

/**
 * node:sqlite DatabaseSync 最小接口：exec/prepare/close。
 * Minimal node:sqlite DatabaseSync interface for init and runtime use.
 */
export interface SingleConnection {
  prepare(sql: string): SingleStatement;
  exec(sql: string): void;
  close(): void;
}

/**
 * node:sqlite Statement 接口。
 * Statement interface (`node:sqlite`).
 */
export interface SingleStatement {
  columns(): readonly unknown[];
  all(...values: any[]): any[];
  run(...values: any[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  /** Return big integers as text to avoid precision loss. */
  setReadBigInts?(enabled: boolean): void;
}

/**
 * 为 SQLite 连接应用标准 PRAGMA：外键、WAL 模式、synchronous、busy_timeout。
 * WAL 模式实现读写完全并发；synchronous=NORMAL 在 WAL 下兼顾安全与性能；
 * busy_timeout 让跨进程锁等待自动重试，避免 database is locked 错误。
 * :memory: 数据库跳过 WAL（无持久化文件），保留外键和 busy_timeout。
 *
 * Apply standard PRAGMAs to a SQLite connection: foreign keys, WAL mode, synchronous,
 * busy_timeout. WAL mode enables true read-write concurrency; synchronous=NORMAL keeps
 * safety under WAL while boosting write throughput; busy_timeout makes cross-process lock
 * contention retry automatically instead of failing fast with "database is locked".
 * :memory: databases skip WAL (no backing file) but keep foreign_keys and busy_timeout.
 */
export function configureSQLiteConnection(db: SingleConnection, filename: string): void {
  const isMemory = filename === ":memory:";
  // foreign_keys 和 busy_timeout 对所有连接都适用
  db.exec("PRAGMA foreign_keys=ON;");
  db.exec("PRAGMA busy_timeout=30000;");
  if (isMemory) {
    // WAL 需要磁盘文件，:memory: 数据库不支持
    return;
  }
  // WAL + synchronous=NORMAL：读写完全并发，写入无需等待读完成
  db.exec("PRAGMA journal_mode=WAL;");
  db.exec("PRAGMA synchronous=NORMAL;");
}

/**
 * 单连接运行时：一条连接串行使用（同一时刻只有一个会话），
 * 语句按 SQL 文本缓存，prepare 比执行本身更贵。
 *
 * Single-connection runtime: serializes sessions on one connection and caches statements by SQL
 * text because preparing is more expensive than executing.
 */
export function createSingleRuntime(dialect: DialectImplementation, db: SingleConnection, unusable: string): RuntimeAdapter {
  const statements = new Map<string, SingleStatement>();
  let tail: Promise<void> = Promise.resolve();
  let broken = false;
  return {
    dialect,
    capabilities: dialect.capabilities,
    translate: dialect.translate,
    acquire: async (): Promise<Session> => {
      const previous = tail;
      let unlock!: () => void;
      tail = new Promise<void>((resolve) => {
        return (unlock = resolve);
      });
      await previous;
      if (broken) {
        unlock();
        throw new OrmError("CLIENT_CLOSED", unusable);
      }
      return {
        execute: async ({ text, values }) => {
          let statement = statements.get(text);
          if (statement === undefined) {
            statement = db.prepare(text);
            statement.setReadBigInts?.(true);
            statements.set(text, statement);
          }
          if (statement.columns().length) {
            const rows = statement.all(...values).map(bigintsAsText);
            return { rows, affectedRows: rows.length };
          }
          const result = statement.run(...values);
          return { rows: [], affectedRows: Number(result.changes), insertId: result.lastInsertRowid };
        },
        begin: async (options) => {
          db.exec(options?.readOnly ? "BEGIN" : "BEGIN IMMEDIATE");
        },
        commit: async () => {
          db.exec("COMMIT");
        },
        rollback: async () => {
          db.exec("ROLLBACK");
        },
        release: (brokenConnection?: boolean) => {
          if (brokenConnection) {
            broken = true;
          }
          unlock();
        },
      };
    },
    close: async (): Promise<void> => {
      statements.clear();
      db.close();
    },
  };
}
