import { describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import { sha256Hex } from "@stll/sha256/bun";

import { corpusAddressHolds } from "@/api/db/schema";
import {
  CORPUS_ADDRESS_HOLD_SETTLE_MS,
  holdCorpusAddressTx,
  releaseCorpusAddressHold,
} from "@/api/lib/legal-search/corpus-address-holds";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";

const databaseUrl = process.env["DATABASE_URL"];
const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

if (!databaseUrl || !enabled) {
  describe.skip("corpus address holds (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {});
  });
} else {
  describe("corpus address holds (postgres)", () => {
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
