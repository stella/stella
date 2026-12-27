import { panic, Result } from "better-result";
import { test } from "bun:test";
import { eq } from "drizzle-orm";

import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  caseLawDecisions,
  caseLawRereadItems,
  caseLawRereadRuns,
  caseLawSources,
} from "@/api/db/schema";
import type { CaseLawCorpusDependencies } from "@/api/handlers/case-law/ingestion/pipeline/dependencies";
import {
  restoreList,
  runList,
} from "@/api/handlers/case-law/ingestion/reread-list";
import { toSafeId } from "@/api/lib/branded-types";
import { writeCorpusDocument } from "@/api/lib/legal-search/corpus-storage";
import { configureS3ForTesting } from "@/api/lib/s3";
import { openGatedTestDatabase } from "@/api/tests/gated-test-database";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";

// Runs in its own process: the parent ends it at one named step and then
// reopens the same committed rows.
const { db } = openGatedTestDatabase(
  process.env["DATABASE_URL"] ?? panic("Missing database"),
);
const scopedDb = transactionScopedDb(db);
const controls = {
  maintenance: scopedDb,
  signal: new AbortController().signal,
  clock: () => 0,
  admitted: async () => await Promise.resolve(true),
  wait: async () => await Promise.resolve(),
};
const exitPoint = process.env["REREAD_TEST_CUT"];
const lost = 86;

test("interrupt a committed reread", async () => {
  const endpoint =
    process.env["REREAD_TEST_STORE"] ?? panic("Missing store");
  configureS3ForTesting({ endpoint });
  const sourceId = toSafeId<"caseLawSource">(
    process.env["REREAD_TEST_SOURCE"] ?? "",
  );
  const runId = toSafeId<"caseLawRereadRun">(
    process.env["REREAD_TEST_RUN"] ?? "",
  );
  const stop = (step: string) => {
    if (step === exitPoint) {
      process.exit(lost);
    }
  };
  const [initial] = await db
    .select({ order: caseLawSources.observationOrder })
    .from(caseLawSources)
    .where(eq(caseLawSources.id, sourceId));
  if (!initial) {
    panic("Missing source");
  }
  const worker: ScopedDb = async (work) => {
    const value = await scopedDb(work);
    const [current] = await db
      .select({
        state: caseLawRereadItems.state,
        attempts: caseLawRereadItems.attempts,
        status: caseLawRereadRuns.status,
        lease: caseLawSources.ingestionLeaseToken,
        order: caseLawSources.observationOrder,
        mirror: caseLawDecisions.corpusMirrorStatus,
      })
      .from(caseLawRereadItems)
      .innerJoin(
        caseLawRereadRuns,
        eq(caseLawRereadRuns.id, caseLawRereadItems.runId),
      )
      .innerJoin(
        caseLawSources,
        eq(caseLawSources.id, caseLawRereadRuns.sourceId),
      )
      .innerJoin(
        caseLawDecisions,
        eq(caseLawDecisions.id, caseLawRereadItems.decisionId),
      )
      .where(eq(caseLawRereadItems.runId, runId));
    if (!current) {
      return panic("Missing item");
    }
    if (current.state === "done") {
      if (current.status === "completed") {
        stop("completion");
      } else if (!current.lease) {
        stop("lease release");
      } else {
        stop(current.mirror === "pending" ? "replacement" : "mirror");
      }
    } else if (current.lease) {
      stop(
        current.order !== initial.order ? "observation" : "source lease",
      );
    } else if (current.attempts) {
      stop("claim");
    }
    return value;
  };
  const ctx = {
    sourceId,
    scopedDb: worker,
    raw: async () =>
      await Promise.resolve(
        Result.ok(
          new TextEncoder().encode(process.env["REREAD_TEST_RAW"]),
        ),
      ),
    corpus: {
      mode: "dual-write",
      transfer: {
        layout: "objects",
        writeObjects: async (...args) => {
          stop("reservation");
          const written = await writeCorpusDocument(...args);
          if (written.isOk()) {
            stop("transfer");
          }
          return written;
        },
      },
    } satisfies CaseLawCorpusDependencies,
  };
  await runList(ctx, runId, { ...controls, maintenance: worker });
  if (exitPoint === "restore") {
    await restoreList(ctx, runId, {
      ...controls,
      apply: true,
      progress: (value) => {
        if (
          typeof value === "object" &&
          value !== null &&
          "reason" in value &&
          value.reason === "restored"
        ) {
          stop("restore");
        }
      },
    });
  }
  panic("Boundary not reached");
});
