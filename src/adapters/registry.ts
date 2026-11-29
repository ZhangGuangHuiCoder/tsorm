import type { Adapter } from "../core/adapter.js";
import { MigrationError } from "../migrations/provider.js";
import type { MigrationProvider } from "../migrations/provider.js";
import { fail } from "../shared/index.js";
import { mysql } from "./mysql/index.js";
import { postgres } from "./postgres/index.js";

// 连接串 scheme 判定 — 适配器与迁移提供者共用
function connectionScheme(value: string): "postgres" | "mysql" | "unsupported" {
  if (/^postgresql:\/\//i.test(value)) return "postgres";
  if (/^(mysql|mariadb):\/\//i.test(value)) return "mysql";
  return "unsupported";
}

const ADAPTER_BUILDERS = { postgres, mysql } as const;
const PROVIDER_IMPORTS = {
  postgres: () => import("./postgres/index.js").then((m) => m.postgresProvider),
  mysql: () => import("./mysql/index.js").then((m) => m.mysqlProvider),
} as const;

const UNSUPPORTED_URL_MSG = "Use a postgresql:// or mysql:// url";

/**
 * 按 scheme 为连接 URL 构建适配器（不同步加载驱动，首次 connect() 时才触发）。
 */
export function adapterFor(connection: string): Adapter {
  if (typeof connection !== "string" || !connection) {
    return fail("Connection requires a URL string");
  }
  const scheme = connectionScheme(connection);
  if (scheme === "unsupported") {
    return fail(UNSUPPORTED_URL_MSG);
  }
  return ADAPTER_BUILDERS[scheme](connection);
}

/**
 * 按 scheme 选择迁移提供者（动态 import，只加载所选数据库的驱动）。
 */
export async function providerFor(url: string): Promise<MigrationProvider> {
  const scheme = connectionScheme(url);
  if (scheme === "unsupported") {
    throw new MigrationError("INVALID_URL", UNSUPPORTED_URL_MSG);
  }
  return PROVIDER_IMPORTS[scheme]();
}
