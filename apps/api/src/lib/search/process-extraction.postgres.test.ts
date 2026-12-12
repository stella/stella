import { panic } from "better-result";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { deferred, waitFor } from "@stll/test-kit";

import { rootDb } from "@/api/db/root";
import { documentProcessingRuns, entities } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { countHeldLockWaiters } from "@/api/tests/helpers/held-lock-waiters";
import type { HolderQuery } from "@/api/tests/helpers/held-lock-waiters";
import { storedDocumentConsumerFixture } from "@/api/tests/helpers/stored-document-consumer";

import { processExtraction } from "./process-extraction";

const databaseUrl = process.env["DATABASE_URL"];
const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

if (!databaseUrl || !enabled) {
  describe.skip("post-commit extraction requests (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {});
  });
} else {
  describe("post-commit extraction requests (postgres)", () => {
    let fixture: ReturnType<typeof storedDocumentConsumerFixture>;
    beforeEach(async () => {
      fixture = storedDocumentConsumerFixture();
      await fixture.seed();
    });
    afterEach(async () => await fixture.dispose());

    // An organization deletion holds the organization row, and its cascade
    // removes the entity's runs before it reaches the entity itself. The run
    // write's gate trigger share-locks the entity and its conflict check then
    // waits on the removed run, so a request that does not queue on the
    // organization first holds the entity the deletion still has to take.
    test("a request queues behind an organization deletion instead of holding the entity it removes", async () => {
      const source = await fixture.addDocument({
        fileName: "Kupní smlouva.docx",
        mimeType: DOCX_MIME_TYPE,
      });
      const enqueued: SafeId<"documentProcessingRun">[] = [];
      const request = async () =>
        await processExtraction(source.entityId, undefined, {
          enqueueRun: async (runId) => {
            enqueued.push(runId);
          },
        });
      // The run the upload's own transaction would have committed.
      await request();
      expect(enqueued).toHaveLength(1);

      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const deleter = openClient().db;
        const holding = deferred<HolderQuery>();
        const release = deferred();
        const deletion = deleter
          .transaction(async (tx) => {
            await tx.execute(
              sql`SELECT id FROM public.organization WHERE id = ${fixture.organizationId} FOR UPDATE`,
            );
            await tx
              .delete(documentProcessingRuns)
              .where(
                eq(
                  documentProcessingRuns.organizationId,
                  fixture.organizationId,
                ),
              );
            holding.resolve(async (text) => await tx.execute(sql.raw(text)));
            await release.promise;
            await tx
              .select({ id: entities.id })
              .from(entities)
              .where(eq(entities.workspaceId, fixture.workspaceId))
              .for("update");
          })
          .finally(() => {
            // A deletion that fails before it holds its locks still
            // releases the test waiting on it.
            holding.reject(new Error("The deletion ended before holding"));
          });
        const repeated = (async () => {
          const onHolder = await holding.promise;
          // Settled up front, so a request that fails while the wait below
          // times out is still reported by this test.
          const settled = Promise.allSettled([request()]);
          try {
            await waitFor(
              async () =>
                (await countHeldLockWaiters(onHolder, {
                  locktypes: ["transactionid", "tuple"],
                })) > 0
                  ? true
                  : undefined,
              { description: "the repeated request to wait on the deletion" },
            );
          } finally {
            release.resolve();
          }
          const [outcome] = await settled;
          if (outcome.status === "rejected") {
            throw outcome.reason;
          }
        })();

        const outcomes = await Promise.allSettled([deletion, repeated]);
        // A rejection reads as the server's reason (a deadlock), not the
        // driver's wrapper around the failed statement.
        expect(
          outcomes.map((outcome) => {
            if (outcome.status === "fulfilled") {
              return "fulfilled";
            }
            const { reason } = outcome;
            return reason instanceof Error && reason.cause instanceof Error
              ? reason.cause.message
              : String(reason);
          }),
        ).toEqual(["fulfilled", "fulfilled"]);
      });

      // The deletion removed the first run; the request queued behind it
      // wrote and handed off a fresh one.
      expect(enqueued).toHaveLength(2);
      const fresh =
        enqueued.at(1) ?? panic("The queued request handed off no run");
      expect(fresh).not.toBe(enqueued.at(0));
      expect(
        await rootDb
          .select({ id: documentProcessingRuns.id })
          .from(documentProcessingRuns)
          .where(eq(documentProcessingRuns.entityId, source.entityId)),
      ).toEqual([{ id: fresh }]);
    });
  });
}
