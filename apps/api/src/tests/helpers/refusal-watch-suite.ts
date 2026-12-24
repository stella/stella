import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import { detached } from "@/api/lib/analytics/capture";

import { besideWatchedRequest, watchRequest } from "./refusal-watch";
import type { RefusalVerdict } from "./refusal-watch";

const PROBE = "public.refusal_watch_probe";

const ADD = `INSERT INTO ${PROBE} VALUES (4, 1)`;
const CHANGE = `UPDATE ${PROBE} SET value = 1 WHERE id = 1`;
const REMOVE = `DELETE FROM ${PROBE} WHERE id = 2`;

type ProbeDatabase = {
  /** One statement in its own transaction. */
  commit: (statement: string) => Promise<void>;
  /** The same on another connection, where the database has one. */
  commitElsewhere: (statement: string) => Promise<void>;
  /** One statement outside any transaction. */
  commitAlone: (statement: string) => Promise<void>;
  /** One statement outside any transaction that names no table. */
  commitUnnamed: (statement: string) => Promise<void>;
  /** One transaction that ends in a rollback. */
  rollBack: (statement: string) => Promise<void>;
};

type RefusalWatchSuite = {
  engine: "pglite" | "postgres";
  withDatabase: (
    run: (database: ProbeDatabase) => Promise<void>,
  ) => Promise<void>;
};

const left = (written: number, replaced: number) => ({
  status: "left",
  writes: [{ replaced, table: PROBE, written }],
});

/** The verdict on a request that runs `work` and is refused. */
const refusedAfter = async (
  work: () => Promise<unknown>,
  kind: "handler" | "tool" = "handler",
): Promise<RefusalVerdict> => {
  let verdict: RefusalVerdict | undefined;
  await watchRequest({
    isRefused: () => true,
    judged: (judged) => {
      verdict = judged;
    },
    kind,
    run: work,
  });
  return verdict ?? panic("The refused request was not judged");
};

const answeredAfter = async (work: () => Promise<unknown>) => {
  await watchRequest({
    isRefused: () => false,
    judged: () => panic("An answered request was judged as refused"),
    run: work,
  });
};

const latch = () => Promise.withResolvers<undefined>();

/** What the watch says of a refused request, the same on each engine. */
export const testRefusalWatch = ({
  engine,
  withDatabase,
}: RefusalWatchSuite) => {
  const probed = (
    title: string,
    run: (database: ProbeDatabase) => Promise<void>,
  ) => {
    test(title, async () => {
      await withDatabase(async (database) => {
        await database.commit(
          `CREATE TABLE ${PROBE} (id int PRIMARY KEY, value int NOT NULL)`,
        );
        await database.commit(`INSERT INTO ${PROBE} VALUES (1, 0), (2, 0)`);
        try {
          await run(database);
        } finally {
          await database.commit(`DROP TABLE ${PROBE}`);
        }
      });
    });
  };

  describe(`a refused request (${engine})`, () => {
    probed("is clean when it wrote nothing", async ({ commit }) => {
      expect(await refusedAfter(async () => await commit("SELECT 1"))).toEqual({
        status: "clean",
      });
    });

    probed(
      "is clean when its transaction rolled back",
      async ({ rollBack }) => {
        expect(
          await refusedAfter(async () => await rollBack(`${ADD}; ${REMOVE}`)),
        ).toEqual({ status: "clean" });
      },
    );

    probed("names an added row", async ({ commit }) => {
      expect(await refusedAfter(async () => await commit(ADD))).toMatchObject(
        left(1, 0),
      );
    });

    probed("names a changed row", async ({ commit }) => {
      expect(
        await refusedAfter(async () => await commit(CHANGE)),
      ).toMatchObject(left(1, 1));
    });

    probed("names a removed row", async ({ commit }) => {
      expect(
        await refusedAfter(async () => await commit(REMOVE)),
      ).toMatchObject(left(0, 1));
    });

    probed("names what another connection wrote for it", async (database) => {
      expect(
        await refusedAfter(async () => await database.commitElsewhere(REMOVE)),
      ).toMatchObject(left(0, 1));
    });

    probed("names what it wrote after its reply", async (database) => {
      expect(
        await refusedAfter(async () => {
          detached(async () => {
            await database.commit("SELECT 1");
            await database.commitElsewhere(ADD);
          }, "refusal-watch.after-reply");
          await Promise.resolve();
        }),
      ).toMatchObject(left(1, 0));
    });

    probed(
      "is not called clean while its detached work goes on",
      async ({ commit }) => {
        const held = latch();
        expect(
          await refusedAfter(async () => {
            detached(async () => await held.promise, "refusal-watch.held");
            await commit("SELECT 1");
          }),
        ).toMatchObject({ status: "unread" });
        held.resolve(undefined);
      },
    );

    probed("is not blamed for a rival's writes", async (database) => {
      const rival = async () =>
        await besideWatchedRequest(async () => {
          await database.commitElsewhere(ADD);
          await database.commitElsewhere(CHANGE);
          await database.commitElsewhere(REMOVE);
        });
      expect(await refusedAfter(rival)).toEqual({ status: "clean" });
      await database.commit(`DELETE FROM ${PROBE} WHERE id = 4`);
      expect(
        await refusedAfter(async () => {
          await besideWatchedRequest(
            async () => await database.commitElsewhere(ADD),
          );
          await database.commit(CHANGE);
        }),
      ).toMatchObject(left(2, 1));
    });

    probed("names what it wrote outside a transaction", async (database) => {
      expect(
        await refusedAfter(async () => await database.commitAlone(ADD)),
      ).toMatchObject(left(1, 0));
    });

    probed(
      "is uncertain where nobody can name the author",
      async (database) => {
        expect(
          await refusedAfter(async () => {
            await besideWatchedRequest(
              async () => await database.commitElsewhere(ADD),
            );
            await database.commitUnnamed(CHANGE);
          }),
        ).toMatchObject({ ...left(2, 1), status: "shared" });
      },
    );

    probed(
      "is not blamed where it looked for the same row",
      async (database) => {
        expect(
          await refusedAfter(async () => {
            await besideWatchedRequest(
              async () => await database.commitElsewhere(REMOVE),
            );
            await database.commit(REMOVE);
            await database.commit(`UPDATE ${PROBE} SET value = 3 WHERE id = 2`);
          }),
        ).toEqual({ status: "clean" });
      },
    );

    probed("is not blamed for an answered request in it", async (database) => {
      expect(
        await refusedAfter(
          async () =>
            await answeredAfter(async () => await database.commit(ADD)),
        ),
      ).toEqual({ status: "clean" });
    });

    probed("answers for the handlers a refused tool ran", async (database) => {
      expect(
        await refusedAfter(
          async () =>
            await answeredAfter(async () => await database.commit(ADD)),
          "tool",
        ),
      ).toMatchObject(left(1, 0));
    });

    probed("is not blamed for a neighbour's request", async (database) => {
      const entered = latch();
      const wrote = latch();
      const neighbour = answeredAfter(async () => {
        await entered.promise;
        await database.commitElsewhere(ADD);
        wrote.resolve(undefined);
      });
      const verdict = await refusedAfter(async () => {
        entered.resolve(undefined);
        await wrote.promise;
      });
      await neighbour;
      expect(verdict).toEqual({ status: "clean" });
    });

    probed(
      "is not blamed for a neighbour's detached work",
      async (database) => {
        const entered = latch();
        const wrote = latch();
        detached(async () => {
          await entered.promise;
          await database.commitElsewhere(ADD);
          wrote.resolve(undefined);
        }, "refusal-watch.neighbour");
        expect(
          await refusedAfter(async () => {
            entered.resolve(undefined);
            await wrote.promise;
          }),
        ).toEqual({ status: "clean" });
      },
    );
  });
};
