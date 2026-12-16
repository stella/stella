import { panic } from "better-result";
import { describe, expect, spyOn, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";

import { sha256Hex } from "@stll/sha256/bun";

import {
  CORPUS_ADDRESS_HOLD_REPORT_ID,
  corpusAddressHoldReports,
  corpusAddressHolds,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  CORPUS_ADDRESS_HOLD_OVERDUE_MS,
  CORPUS_ADDRESS_HOLD_REPORT_AGAIN_MS,
  CORPUS_ADDRESS_HOLD_SETTLE_MS,
  holdCorpusAddressTx,
  releaseCorpusAddressHold,
  reportCorpusAddressHoldAges,
} from "@/api/lib/legal-search/corpus-address-holds";
import { logger } from "@/api/lib/observability/logger";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { waitForBlockedPid } from "@/api/tests/helpers/wait-for-blocked-pid";

const databaseUrl = process.env["DATABASE_URL"];
const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

if (!databaseUrl || !enabled) {
  describe.skip("corpus address holds (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {});
  });
} else {
  const packAddress = () =>
    `legal-corpus/packs/jurisdiction=CZE/${sha256Hex(Bun.randomUUIDv7())}.stlpack`;

  const backendPid = async (tx: Transaction): Promise<number> => {
    const pid = (
      await tx.execute(sql`SELECT pg_backend_pid() AS pid`, "objects")
    ).at(0)?.["pid"];
    return typeof pid === "number" ? pid : panic("Missing backend pid");
  };

  const overdueHold = (address: string) => ({
    address,
    attemptedAt: sql`clock_timestamp()`,
    createdAt: sql`clock_timestamp() - make_interval(secs => ${(2 * CORPUS_ADDRESS_HOLD_OVERDUE_MS) / 1000})`,
  });

  describe("corpus address holds (postgres)", () => {
    test("two replicas at once make one overdue report an hour", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const observer = openClient();
        const first = transactionScopedDb(openClient().db);
        const second = transactionScopedDb(openClient().db);
        const overdue = [packAddress(), packAddress()];
        const error = spyOn(logger, "error").mockImplementation(
          () => undefined,
        );

        /** Both replicas report; the second meets the first's open report. */
        const reportTogether = async () => {
          const reported = Promise.withResolvers<number>();
          const waiting = Promise.withResolvers<number>();
          const resume = Promise.withResolvers<undefined>();
          const ahead = reportCorpusAddressHoldAges(
            async (work) =>
              await first(async (tx) => {
                const pid = await backendPid(tx);
                const result = await work(tx);
                reported.resolve(pid);
                await resume.promise;
                return result;
              }),
          );
          const runs = [ahead];
          try {
            // A run that fails before its report ends the wait with its error.
            await Promise.race([reported.promise, ahead]);
            const behind = reportCorpusAddressHoldAges(
              async (work) =>
                await second(async (tx) => {
                  waiting.resolve(await backendPid(tx));
                  return await work(tx);
                }),
            );
            runs.push(behind);
            await Promise.race([waiting.promise, behind]);
            await waitForBlockedPid(observer.sql, {
              waitingPid: await waiting.promise,
              holdingPid: await reported.promise,
            });
          } finally {
            resume.resolve(undefined);
            await Promise.all(runs);
          }
        };
        const lastReport = eq(
          corpusAddressHoldReports.id,
          CORPUS_ADDRESS_HOLD_REPORT_ID,
        );

        try {
          await observer.db.delete(corpusAddressHoldReports).where(lastReport);
          await observer.db
            .insert(corpusAddressHolds)
            .values(overdue.map(overdueHold));

          await reportTogether();
          expect(error).toHaveBeenCalledTimes(1);
          await reportCorpusAddressHoldAges(second);
          expect(error).toHaveBeenCalledTimes(1);

          await observer.db
            .update(corpusAddressHoldReports)
            .set({
              reportedAt: sql`clock_timestamp() - make_interval(secs => ${(2 * CORPUS_ADDRESS_HOLD_REPORT_AGAIN_MS) / 1000})`,
            })
            .where(lastReport);
          await reportTogether();
          expect(error).toHaveBeenCalledTimes(2);
        } finally {
          error.mockRestore();
          await observer.db
            .delete(corpusAddressHolds)
            .where(inArray(corpusAddressHolds.address, overdue));
          await observer.db.delete(corpusAddressHoldReports).where(lastReport);
        }
      });
    });

    test("a paused release does not end the hold that replaced its own", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const paused = transactionScopedDb(openClient().db);
        const other = openClient();
        const otherDb = transactionScopedDb(other.db);
        const { signal } = new AbortController();
        const address = `legal-corpus/packs/jurisdiction=CZE/${sha256Hex(Bun.randomUUIDv7())}.stlpack`;
        const ofAddress = eq(corpusAddressHolds.address, address);

        /** A hold whose whole settle time is over. */
        const settledHold = async () => {
          await otherDb(
            async (tx) =>
              await holdCorpusAddressTx(tx, {
                address,
                findUser: async () => await Promise.resolve(null),
              }),
          );
          await other.db
            .update(corpusAddressHolds)
            .set({
              attemptedAt: sql`${corpusAddressHolds.attemptedAt} - make_interval(secs => ${CORPUS_ADDRESS_HOLD_SETTLE_MS / 1000})`,
            })
            .where(ofAddress);
        };

        // What the store holds at the address, and the pause after its first
        // answer.
        let stored = false;
        const answers: boolean[] = [];
        const asked = Promise.withResolvers<undefined>();
        const resume = Promise.withResolvers<undefined>();

        try {
          await settledHold();
          const release = releaseCorpusAddressHold({
            address,
            scopedDb: paused,
            signal,
            exists: async () => {
              const answer = stored;
              answers.push(answer);
              if (answers.length === 1) {
                asked.resolve(undefined);
                await resume.promise;
              }
              return answer;
            },
          });
          await asked.promise;

          expect(
            await releaseCorpusAddressHold({
              address,
              scopedDb: otherDb,
              signal,
              exists: async () => await Promise.resolve(stored),
            }),
          ).toEqual({ type: "released" });
          // Written again, and its next removal never landed.
          stored = true;
          await settledHold();
          const [replacement] = await other.db
            .select()
            .from(corpusAddressHolds)
            .where(ofAddress);

          resume.resolve(undefined);
          expect(await release).toEqual({ type: "stored" });
          expect(answers).toEqual([false, true]);
          expect(
            await other.db.select().from(corpusAddressHolds).where(ofAddress),
          ).toEqual(replacement === undefined ? [] : [replacement]);
          expect(replacement).toBeDefined();
        } finally {
          resume.resolve(undefined);
          await other.db.delete(corpusAddressHolds).where(ofAddress);
        }
      });
    });
  });
}
