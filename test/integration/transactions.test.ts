// Transactions: commit and rollback, automatic joining, failure semantics, nesting, timeout and isolation levels.
import { describe, expect, test } from "bun:test";
import { OrmError } from "../../src/index.js";
import type { RuntimeAdapter, Session } from "../../src/core/adapter.js";
import { postgres } from "../../src/adapters/postgres/index.js";
import { createClient, eachDatabase, expectOrmError, makeUser } from "../helpers/client.js";

const transactionHarness = () => {
  // Dialect/capabilities come from the postgres adapter without connecting; sessions are fakes.
  const base = postgres("postgresql://u:p@localhost/app");
  const calls = { begin: 0, commit: 0, rollback: 0, release: 0 };
  const session: Session = {
    execute: async () => {
      return { rows: [], affectedRows: 0 };
    },
    begin: async () => {
      calls.begin++;
    },
    commit: async () => {
      calls.commit++;
    },
    rollback: async () => {
      calls.rollback++;
    },
    release: async () => {
      calls.release++;
    },
  };
  let acquire = async (): Promise<Session> => {
    return session;
  };
  const runtime: RuntimeAdapter = {
    dialect: base.dialect,
    capabilities: base.capabilities,
    translate: base.translate,
    acquire: () => {
      return acquire();
    },
    close: async () => {},
  };
  const db = createClient({
    adapter: {
      name: base.name,
      dialect: base.dialect,
      capabilities: base.capabilities,
      translate: base.translate,
      connect: () => {
        return runtime;
      },
    },
  });
  return {
    calls,
    db,
    session,
    setAcquire(next: () => Promise<Session>) {
      acquire = next;
    },
  };
};

describe("transaction connection wait", () => {
  test("uses a connection acquired before maxWait", async () => {
    const harness = transactionHarness();
    expect(await harness.db.$transaction(async () => "acquired", { maxWait: 100 })).toBe("acquired");
    expect(harness.calls).toEqual({ begin: 1, commit: 1, rollback: 0, release: 1 });
    await harness.db.$close();
  });

  test("rejects when acquisition exceeds maxWait", async () => {
    const harness = transactionHarness();
    let rejectAcquire!: (error: Error) => void;
    harness.setAcquire(() => {
      return new Promise((_, reject) => {
        rejectAcquire = reject;
      });
    });
    await expectOrmError(
      harness.db.$transaction(async () => {}, { maxWait: 10 }),
      "TRANSACTION_MAX_WAIT",
    );
    expect(harness.calls).toEqual({ begin: 0, commit: 0, rollback: 0, release: 0 });
    rejectAcquire(new Error("acquisition stopped"));
    await Bun.sleep(0);
    await harness.db.$close();
  });

  test("releases a late session once without beginning it", async () => {
    const harness = transactionHarness();
    let deliver!: (session: Session) => void;
    harness.setAcquire(() => {
      return new Promise((resolve) => {
        deliver = resolve;
      });
    });
    await expectOrmError(
      harness.db.$transaction(async () => {}, { maxWait: 10 }),
      "TRANSACTION_MAX_WAIT",
    );
    deliver(harness.session);
    await Bun.sleep(0);
    expect(harness.calls).toEqual({ begin: 0, commit: 0, rollback: 0, release: 1 });
    await harness.db.$close();
  });
});

eachDatabase("transactions", (ctx) => {
  // Commits when the callback returns normally and passes through its return value
  test("commits when the callback returns and passes its result through", async () => {
    const result = await ctx.db.$transaction(async (tx) => {
      const user = await tx.user.create({ data: { email: "tx@x.com" } });
      await tx.post.create({ data: { title: "in tx", authorId: user.id } });
      return user.id;
    });
    expect(result).toBeNumber();
    expect(await ctx.db.post.count({ where: { authorId: result } })).toBe(1);
  });

  // Rolls back when the callback throws and re-throws the error as-is
  test("rolls back when the callback throws and preserves the error", async () => {
    const boom = new Error("boom");
    const caught = await ctx.db
      .$transaction(async (tx) => {
        await tx.user.create({ data: { email: "gone@x.com" } });
        throw boom;
      })
      .catch((e) => {
        return e;
      });
    expect(caught).toBe(boom);
    expect(await ctx.db.user.count()).toBe(0);
  });

  // Root client calls inside the callback join the current transaction
  test("root client calls inside the callback join the transaction", async () => {
    await ctx.db
      .$transaction(async () => {
        await ctx.db.user.create({ data: { email: "als@x.com" } });
        expect(await ctx.db.user.count()).toBe(1);
        throw new Error("rollback");
      })
      .catch(() => {});
    expect(await ctx.db.user.count()).toBe(0);
  });

  // Reads inside a transaction see its own uncommitted writes
  test("reads inside a transaction see its own uncommitted writes", async () => {
    await ctx.db.$transaction(async (tx) => {
      const user = await tx.user.create({ data: { email: "see@x.com", name: "v1" } });
      await tx.user.update({ where: { id: user.id }, data: { name: "v2" } });
      expect((await tx.user.findUniqueOrThrow({ where: { id: user.id } })).name).toBe("v2");
    });
  });

  // A failed statement forces rollback even if the error is caught
  test("a failed statement aborts the transaction even if the error is caught", async () => {
    await makeUser(ctx.db, { email: "dup@x.com" });
    const error = await ctx.db
      .$transaction(async (tx) => {
        await tx.user.create({ data: { email: "first@x.com" } });
        await tx.user.create({ data: { email: "dup@x.com" } }).catch(() => {});
        await tx.user.create({ data: { email: "after@x.com" } });
      })
      .catch((e) => {
        return e;
      });
    expect(error).toBeInstanceOf(OrmError);
    expect(error.code).toBe("TRANSACTION_ABORTED");
    expect(await ctx.db.user.count()).toBe(1);
  });

  // Using tx after the transaction ends raises TRANSACTION_CLOSED
  test("using tx after the transaction ends raises TRANSACTION_CLOSED", async () => {
    let leaked: any;
    await ctx.db.$transaction(async (tx) => {
      leaked = tx;
    });
    await expectOrmError(leaked.user.count(), "TRANSACTION_CLOSED");
  });

  // Nested $transaction joins the outer transaction
  test("nested $transaction joins the outer transaction", async () => {
    await ctx.db
      .$transaction(async (tx) => {
        await tx.user.create({ data: { email: "outer@x.com" } });
        await ctx.db.$transaction(async (inner) => {
          await inner.user.create({ data: { email: "inner@x.com" } });
        });
        throw new Error("rollback both");
      })
      .catch(() => {});
    expect(await ctx.db.user.count()).toBe(0);
  });

  // Nested transactions cannot set timeout / maxWait
  test("nested transactions cannot set timing options", async () => {
    const error = await ctx.db
      .$transaction(async () => {
        await ctx.db.$transaction(async () => {}, { timeout: 1000 });
      })
      .catch((e) => {
        return e;
      });
    expect(error.code).toBe("TRANSACTION_OPTIONS");
  });

  // Concurrent operations inside one transaction run serially
  test("concurrent operations inside one transaction run serially", async () => {
    await ctx.db.$transaction(async (tx) => {
      await Promise.all(
        Array.from({ length: 10 }, (_, i) => {
          return tx.user.create({ data: { email: `c${i}@x.com` } });
        }),
      );
    });
    expect(await ctx.db.user.count()).toBe(10);
  });

  // Timeout rolls back a long transaction
  test("timeout rolls back a long transaction", async () => {
    const error = await ctx.db
      .$transaction(
        async (tx) => {
          await tx.user.create({ data: { email: "slow@x.com" } });
          await Bun.sleep(300);
          await tx.user.count();
        },
        { timeout: 100 },
      )
      .catch((e) => {
        return e;
      });
    expect(error).toBeInstanceOf(OrmError);
    expect(error.code).toBe("TRANSACTION_TIMEOUT");
    expect(await ctx.db.user.count()).toBe(0);
  });

  // Isolation levels follow the adapter capabilities, raise UNSUPPORTED_CAPABILITY when unsupported
  test("isolation levels follow the adapter capabilities", async () => {
    const levels = ctx.db.$capabilities.isolationLevels;
    for (const level of ["read committed", "repeatable read", "serializable"] as const) {
      const run = ctx.db.$transaction(
        async (tx) => {
          return tx.user.count();
        },
        { isolationLevel: level },
      );
      if (levels.includes(level)) {
        expect(await run).toBe(0);
      } else {
        await expectOrmError(run, "UNSUPPORTED_CAPABILITY");
      }
    }
  });

  // findManyAndCount inside a transaction needs snapshot isolation
  test("findManyAndCount requires a snapshot isolation level inside a transaction", async () => {
    await makeUser(ctx.db);
    const ok = await ctx.db.$transaction(
      async (tx) => {
        return tx.user.findManyAndCount({});
      },
      {
        isolationLevel: "serializable",
      },
    );
    expect(ok.total).toBe(1);
    if (ctx.target === "postgres") {
      await expectOrmError(
        ctx.db.$transaction(async (tx) => {
          return tx.user.findManyAndCount({});
        }),
        "TRANSACTION_ISOLATION",
      );
    }
  });

  // Raw queries also participate in the transaction
  test("raw queries participate in the transaction", async () => {
    const user = await makeUser(ctx.db, { name: "raw" });
    const table = ctx.target === "mysql" || ctx.target === "mariadb" ? "`app_User`" : '"app_User"';
    const caught = await ctx.db
      .$transaction(async (tx) => {
        await tx.$executeRaw`DELETE FROM ${rawIdent(table)} WHERE id = ${user.id}`;
        expect(await tx.user.count()).toBe(0);
        throw new Error("undo");
      })
      .catch((e) => {
        return e;
      });
    // Rollback must be triggered by the intentionally thrown undo, not by SQL failure (otherwise tests with bad table names would silently pass after swallowing the error)
    expect(caught).toBeInstanceOf(Error);
    expect(caught.message).toBe("undo");
    expect(await ctx.db.user.count()).toBe(1);
  });

  // $close cannot be called inside a transaction
  test("$close cannot be called inside a transaction", async () => {
    await expectOrmError(
      ctx.db.$transaction(async () => {
        return ctx.db.$close();
      }),
      "TRANSACTION_SCOPE",
    );
  });
});

import { sql } from "../../src/index.js";
/** Embeds a trusted identifier as SQL text (not a parameter) into raw templates. */
function rawIdent(text: string) {
  const strings = Object.assign([text], { raw: [text] }) as unknown as TemplateStringsArray;
  return sql(strings);
}
