import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import {
  afterCommit,
  openTransactionCommitEffects,
  withDeferredCommitEffects,
} from "@/api/lib/idempotency/commit-effects";

/** Run `work` as a nested scope that commits, or rolls back when it throws. */
const nested = async (independent: boolean, work: () => Promise<void>) => {
  const scope = openTransactionCommitEffects({ independent });
  let durable = false;
  try {
    await scope.run(work);
    durable = true;
  } finally {
    scope.settle(durable);
  }
};

describe("commit effects", () => {
  test("outside a deferred transaction an effect runs at once", () => {
    const ran: string[] = [];
    afterCommit(() => {
      ran.push("notify");
    });
    expect(ran).toEqual(["notify"]);
  });

  test("inside a deferred transaction effects wait for its commit, in order", async () => {
    const ran: string[] = [];
    const value = await withDeferredCommitEffects(
      async () => {
        afterCommit(() => {
          ran.push("notify");
        });
        await Promise.resolve();
        afterCommit(() => {
          ran.push("flush");
        });
        expect(ran).toEqual([]);
        return "written";
      },
      () => true,
    );
    expect(value).toBe("written");
    expect(ran).toEqual(["notify", "flush"]);
  });

  test("a transaction that does not commit drops its effects", async () => {
    const ran: string[] = [];
    await withDeferredCommitEffects(
      async () => {
        afterCommit(() => {
          ran.push("notify");
        });
        return await Promise.resolve("refused");
      },
      () => false,
    );
    const rejection = await rejectionOf(
      withDeferredCommitEffects(
        async () => {
          afterCommit(() => {
            ran.push("notify");
          });
          await Promise.resolve();
          panic("rolled back");
        },
        () => true,
      ),
    );
    expect(rejection).toMatchObject({ message: "rolled back" });
    expect(ran).toEqual([]);
  });

  test("detached work that outlives a dropped transaction cannot revive its effects", async () => {
    const ran: string[] = [];
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let late: Promise<void> | undefined;
    await withDeferredCommitEffects(
      async () => {
        const registerLate = async () => {
          await gate;
          afterCommit(() => {
            ran.push("late");
          });
        };
        late = registerLate();
        await Promise.resolve();
      },
      () => false,
    );
    release();
    await late;
    expect(ran).toEqual([]);
  });

  test("a savepoint's effects wait for the outer commit and drop with its own rollback", async () => {
    const ran: string[] = [];
    await withDeferredCommitEffects(
      async () => {
        await nested(false, async () => {
          afterCommit(() => {
            ran.push("kept");
          });
          await Promise.resolve();
        });
        await rejectionOf(
          nested(false, async () => {
            afterCommit(() => {
              ran.push("rolled back");
            });
            await Promise.resolve();
            panic("savepoint rolled back");
          }),
        );
        expect(ran).toEqual([]);
      },
      () => true,
    );
    expect(ran).toEqual(["kept"]);
  });

  test("an independent transaction's effects outlive an enclosing rollback", async () => {
    const ran: string[] = [];
    await rejectionOf(
      withDeferredCommitEffects(
        async () => {
          await nested(true, async () => {
            afterCommit(() => {
              ran.push("own commit");
            });
            await Promise.resolve();
          });
          afterCommit(() => {
            ran.push("outer write");
          });
          expect(ran).toEqual([]);
          panic("outer rolled back");
        },
        () => true,
      ),
    );
    expect(ran).toEqual(["own commit"]);
  });

  test("work still running in a committed scope answers to the open parent", async () => {
    const ran: string[] = [];
    let late = () => {};
    await withDeferredCommitEffects(
      async () => {
        await nested(false, async () => {
          late = () => {
            afterCommit(() => {
              ran.push("late");
            });
          };
          await Promise.resolve();
        });
        // A continuation of the released savepoint, before the outer commit.
        await nested(false, async () => {
          await Promise.resolve();
        });
        late();
        expect(ran).toEqual([]);
      },
      () => true,
    );
    expect(ran).toEqual(["late"]);
  });
});
