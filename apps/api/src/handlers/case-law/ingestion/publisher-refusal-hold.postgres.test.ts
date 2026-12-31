import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  REFUSED_DOCUMENTS,
  refusedDocuments,
} from "@stll/case-law-ingestion-core/publisher-refusal-hold";
import { getPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";

import type { ScopedDb } from "@/api/db/safe-db";
import { caseLawDecisions, caseLawSources } from "@/api/db/schema";
import { createIngestionDb, markRlsDatabase } from "@/api/db/scoped";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import {
  isReadRefusal,
  READ_OUTCOME_METADATA_KEY,
} from "@/api/lib/errors/read-outcome";
import { withCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { openGatedTestDatabase } from "@/api/tests/gated-test-database";
import {
  controlledSourceRowFields,
  fixtureProceedingCheck,
} from "@/api/tests/helpers/controlled-source-row";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import {
  postgresOnly,
  withLogicalPublisherWaits,
} from "@/api/tests/helpers/ingestion-cycle-fixture";
import { elapsePublisherHold } from "@/api/tests/helpers/publisher-hold";
import { withTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock } from "@/api/tests/helpers/test-tool-set";

import { registerSharedPublisherGate } from "./adapters/publisher-request-gate";
import { runIngestionPipeline } from "./pipeline";

const url = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const worker = process.env["CRAWL_TEST_SOURCE"];
const adapterKey = ADAPTER_KEYS.CZ_NS;
const ids = Array.from({ length: 10 }, (_, i) =>
  String(i + 1).padStart(32, "A"),
);
const pair = ids.slice(2, 4);
if (!url || !runPostgresTests) {
  describe.skip("publisher refusal restart on Postgres", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(runPostgresTests).toBe(true);
      expect(url).toBeTruthy();
    });
  });
} else {
  const { db } = openGatedTestDatabase(url);
  if (worker) {
    registerSharedPublisherGate();
    const sourceId = toSafeId<"caseLawSource">(worker);
    const ingestionDb = createIngestionDb(markRlsDatabase(db));
    const scopedDb: ScopedDb = async (callback) => await ingestionDb(callback);
    test("one crawl in a fresh process", async () => {
      const storage = startFakeS3();
      const sent: string[] = [];
      const paragraph =
        "Nejvyšší soud rozhodl o podaném dovolání. Soud prvního stupně rozsudkem zamítl žalobu a odvolací soud jeho rozsudek potvrdil.";
      try {
        await withTestFetch(
          asFetchMock(async (input: string | URL | Request) => {
            const target = new URL(
              input instanceof Request ? input.url : input,
            );
            if (target.searchParams.has("ReadViewEntries")) {
              return Response.json({
                "@toplevelentries": "11",
                viewentry: ids.map((id, i) => ({
                  "@unid": id,
                  entrydata: [
                    {
                      "@name": "znacka",
                      text: { "0": `22 Cdo ${1001 + i}/2026` },
                    },
                  ],
                })),
              });
            }
            const id = target.pathname.split("/").at(-1) ?? "";
            if (target.pathname.includes("/WebPrint/")) {
              return new Response(
                `<html><body><table id="box-table-a"><tr><td>Soud:</td><td>Nejvyšší soud</td></tr></table><p align="center">USNESENÍ</p><p>${paragraph}</p></body></html>`,
              );
            }
            sent.push(id);
            return pair.includes(id)
              ? new Response(null, { status: 403 })
              : new Response(
                  `<html><body><font face="Times New Roman">${paragraph}</font></body></html>`,
                );
          }),
          async () =>
            await withLogicalPublisherWaits(async () => {
              const result = await withCaseLawSourceIngestionLease(
                { scopedDb, sourceId },
                async (sourceLease) =>
                  await runIngestionPipeline({
                    publisherGate: getPublisherRequestGate(),
                    checkPublisherProceedings:
                      fixtureProceedingCheck(adapterKey),
                    source: sourceLease.source,
                    sourceLease,
                    scopedDb,
                    maxPages: 1,
                    corpus: postgresOnly,
                  }),
              );
              expect(sent).toEqual(
                result?.stopKind === "publisher_refusal"
                  ? ids.slice(0, 4)
                  : ids.filter((id) => !pair.includes(id)),
              );
            })(undefined),
        );
      } finally {
        storage.stop();
      }
    });
  } else {
    // timeout: two workers independently open the committed source.
    test("a restarted crawl reads only the stored refusal identities", async () => {
      const sourceId = createSafeId<"caseLawSource">();
      const run = async () => {
        const child = Bun.spawn(
          [
            process.execPath,
            "test",
            "--preload",
            "./src/tests/setup-env.ts",
            import.meta.path,
          ],
          {
            env: { ...process.env, CRAWL_TEST_SOURCE: sourceId },
            stdout: "ignore",
            stderr: "pipe",
            timeout: 45_000,
          },
        );
        const [code, errors] = await Promise.all([
          child.exited,
          new Response(child.stderr).text(),
        ]);
        expect(code, errors).toBe(0);
      };
      const read = async () =>
        (
          await db
            .select({
              cursor: caseLawSources.syncCursor,
              config: caseLawSources.config,
            })
            .from(caseLawSources)
            .where(eq(caseLawSources.id, sourceId))
        ).at(0);
      await db.insert(caseLawSources).values({
        id: sourceId,
        adapterKey,
        name: "Restart fixture",
        syncCursor: "1",
        ...controlledSourceRowFields(adapterKey),
      });
      try {
        await run();
        const held = await read();
        expect(held?.cursor).toBe("1");
        expect(Object.values(refusedDocuments(held?.config))).toEqual([
          403, 403,
        ]);
        await elapsePublisherHold({ db, sourceId });
        await run();
        const after = await read();
        expect(after?.cursor).not.toBe("1");
        expect(after?.config?.[REFUSED_DOCUMENTS]).toBeUndefined();
        const rows = await db
          .select({
            id: caseLawDecisions.sourceDocumentId,
            text: caseLawDecisions.fulltext,
            metadata: caseLawDecisions.metadata,
          })
          .from(caseLawDecisions)
          .where(eq(caseLawDecisions.sourceId, sourceId));
        expect(
          rows
            .filter((row) => row.text)
            .map((row) => row.id ?? panic("missing document id"))
            .toSorted(),
        ).toEqual(ids.filter((id) => !pair.includes(id)).toSorted());
        expect(
          rows
            .filter((row) =>
              isReadRefusal(row.metadata?.[READ_OUTCOME_METADATA_KEY]),
            )
            .map((row) => row.id ?? panic("missing document id"))
            .toSorted(),
        ).toEqual(pair);
      } finally {
        await db.delete(caseLawSources).where(eq(caseLawSources.id, sourceId));
      }
    }, 100_000);
  }
}
