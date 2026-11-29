// Lazy connection runtime lifecycle regressions: close races, retry on failure, close semantics,
// plus engine regressions that only need a fake session (logging, transaction timeout, concurrent close).
import { describe, expect, test } from "bun:test";
import { observeAdapter } from "../../src/core/events.js";
import { mysql } from "../../src/adapters/mysql/index.js";
import { createClient } from "../../src/core/client.js";
import { parseSchema } from "../../src/schema/index.js";
import { OrmError } from "../../src/shared/index.js";
import type { Adapter, RuntimeAdapter, Session } from "../../src/core/adapter.js";

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

const session = (): Session => {
  return {
    execute: async () => {
      return { rows: [], affectedRows: 0 };
    },
    begin: async () => {},
    commit: async () => {},
    rollback: async () => {},
    release: () => {},
  };
};

/** Reuse real dialect/capabilities, but connections and sessions are fake; tests don't touch the driver. */
const runtime = (base: Adapter, acquire: RuntimeAdapter["acquire"] = async () => session(), close: RuntimeAdapter["close"] = async () => {}): RuntimeAdapter => {
  return { dialect: base.dialect, capabilities: base.capabilities, translate: base.translate, acquire, close };
};

/** MySQL adapter metadata without a server: connect() is always overridden below. */
const offlineAdapter = (): Adapter => {
  return mysql("mysql://u:p@localhost/app");
};

describe("observed adapter lifecycle", () => {
  test("close drains an in-flight acquire before closing the pool", async () => {
    const base = offlineAdapter();
    const lease = deferred<Session>();
    const entered = deferred<void>();
    let closes = 0;
    const observed = observeAdapter({
      ...base,
      connect: () => {
        return runtime(
          base,
          () => {
            entered.resolve();
            return lease.promise;
          },
          async () => {
            closes++;
          },
        );
      },
    });
    const acquiring = observed.acquire();
    await entered.promise; // lease has been registered
    const closing = observed.close();
    expect(closes).toBe(0);
    let done = false;
    void closing.then(() => {
      done = true;
    });
    await Bun.sleep(0);
    expect(done).toBeFalse();
    const leased = session();
    lease.resolve(leased);
    expect(await acquiring).toBe(leased);
    await closing;
    expect(closes).toBe(1);
    await leased.release();
  });

  test("acquire after close fails with CLIENT_CLOSED", async () => {
    const observed = observeAdapter(offlineAdapter());
    await observed.close(); // never connected, no need to close the underlying pool
    try {
      await observed.acquire();
      throw new Error("expected CLIENT_CLOSED");
    } catch (error) {
      expect(error).toBeInstanceOf(OrmError);
      expect((error as OrmError).code).toBe("CLIENT_CLOSED");
    }
  });

  test("an acquire waiting for the connection is rejected when close wins", async () => {
    const base = offlineAdapter();
    const opening = deferred<RuntimeAdapter>();
    const connected = deferred<void>();
    let acquires = 0;
    const observed = observeAdapter({
      ...base,
      connect: () => {
        connected.resolve();
        return opening.promise;
      },
    });
    const acquiring = observed.acquire();
    await connected.promise;
    const closing = observed.close();
    opening.resolve(
      runtime(base, async () => {
        acquires++;
        return session();
      }),
    );
    await expect(acquiring).rejects.toMatchObject({ code: "CLIENT_CLOSED" });
    await closing;
    expect(acquires).toBe(0);
  });

  test("a failed connect can be retried on the next acquire", async () => {
    const base = offlineAdapter();
    const leased = session();
    let attempts = 0;
    const observed = observeAdapter({
      ...base,
      connect: () => {
        attempts++;
        if (attempts === 1) {
          throw new Error("offline");
        }
        return runtime(base, async () => {
          return leased;
        });
      },
    });
    await expect(observed.acquire()).rejects.toThrow("offline");
    expect(await observed.acquire()).toBe(leased);
    expect(attempts).toBe(2);
    await leased.release();
    await observed.close();
  });
});

describe("engine regressions with a fake session", () => {
  const empty = parseSchema("model Item {\n id: int @id @auto\n value: string\n}");

  test("logging preserves optional cancellation and its session receiver", async () => {
    const base = offlineAdapter();
    let cancelled = 0;
    const sessionWithCancel = {
      ...session(),
      async cancel() {
        expect(this).toBe(sessionWithCancel);
        cancelled++;
      },
    };
    const observed = await observeAdapter(
      {
        ...base,
        connect: () => {
          return runtime(base, async () => {
            return sessionWithCancel;
          });
        },
      },
      () => {},
    );
    const observedSession = await observed.acquire();
    expect(typeof observedSession.cancel).toBe("function");
    await observedSession.cancel!();
    expect(cancelled).toBe(1);
    await observedSession.release();
    await observed.close();
  });

  test("a logged transaction cancels an in-flight statement on timeout", async () => {
    const base = offlineAdapter();
    const finish = deferred<void>();
    let cancelled = 0;
    const db = createClient(empty, {
      logger: () => {},
      adapter: {
        name: base.name,
        dialect: base.dialect,
        capabilities: base.capabilities,
        translate: base.translate,
        connect: () => {
          return {
            ...runtime(base),
            async acquire() {
              const leased = session();
              return {
                ...leased,
                async execute() {
                  await finish.promise;
                  return { rows: [], affectedRows: 0 };
                },
                async cancel() {
                  cancelled++;
                  finish.resolve();
                },
              };
            },
          };
        },
      },
    });
    const transaction = db.$transaction(
      async (tx) => {
        return tx.$executeRaw`SELECT 1`;
      },
      { timeout: 20 },
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const error = await Promise.race([
      transaction.catch((error) => {
        return error;
      }),
      new Promise((resolve) => {
        timer = setTimeout(() => {
          return resolve(null);
        }, 500);
      }),
    ]);
    if (timer) {
      clearTimeout(timer);
    }
    const cancelCount = cancelled;
    finish.resolve();
    await transaction.catch(() => {});
    await db.$close();
    expect(cancelCount).toBe(1);
    expect(error).toMatchObject({ code: "TRANSACTION_TIMEOUT" });
  });

  test("concurrent close calls through extended clients await the same shutdown", async () => {
    const base = offlineAdapter();
    const started = deferred<void>();
    const finish = deferred<void>();
    let closes = 0;
    const db = createClient(empty, {
      adapter: {
        name: base.name,
        dialect: base.dialect,
        capabilities: base.capabilities,
        translate: base.translate,
        connect: () => {
          return {
            ...runtime(base),
            async close() {
              closes++;
              started.resolve();
              await finish.promise;
            },
          };
        },
      },
    });
    // Trigger one operation first to establish the connection, then verify concurrent closes share the same release.
    await db.$transaction(async () => {});
    const first = db.$close();
    await started.promise;
    let completed = false;
    const second = db
      .$extend()
      .$close()
      .then(() => {
        completed = true;
      });
    await Promise.resolve();
    await Promise.resolve();
    const premature = completed;
    finish.resolve();
    await Promise.all([first, second]);
    expect(premature).toBe(false);
    expect(closes).toBe(1);
  });

  test("concurrent close callers observe the same shutdown error", async () => {
    const base = offlineAdapter();
    const finish = deferred<void>();
    const failure = new Error("close failed");
    const db = createClient(empty, {
      adapter: {
        name: base.name,
        dialect: base.dialect,
        capabilities: base.capabilities,
        translate: base.translate,
        connect: () => {
          return {
            ...runtime(base),
            async close() {
              await finish.promise;
              throw failure;
            },
          };
        },
      },
    });
    // Trigger one operation first to establish the connection, then verify close error propagation.
    await db.$transaction(async () => {});
    const results = Promise.allSettled([db.$close(), db.$extend().$close()]);
    finish.resolve();
    expect(
      (await results).map((result) => {
        return result.status;
      }),
    ).toEqual(["rejected", "rejected"]);
  });

  test("timeout cancellation remains armed while queued statements drain", async () => {
    const schema = parseSchema("model Item { id: int @id @auto }");
    const base = offlineAdapter();
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let cancelled = 0;
    const db: any = createClient(schema, {
      adapter: {
        name: base.name,
        dialect: base.dialect,
        capabilities: base.capabilities,
        translate: base.translate,
        connect: () => {
          return {
            ...runtime(base),
            async acquire() {
              const leased = session();
              return {
                ...leased,
                async execute() {
                  await pending;
                  return { rows: [], affectedRows: 0 };
                },
                async cancel() {
                  cancelled++;
                  finish();
                },
              };
            },
          };
        },
      },
    });
    const fallback = setTimeout(finish, 150);
    try {
      await expect(
        db.$transaction(
          async (tx: any) => {
            void tx.$executeRaw`SELECT 1`.catch(() => {});
          },
          { timeout: 20 },
        ),
      ).rejects.toMatchObject({ code: "TRANSACTION_TIMEOUT" });
      expect(cancelled).toBe(1);
    } finally {
      clearTimeout(fallback);
      finish();
      await db.$close();
    }
  });
});
