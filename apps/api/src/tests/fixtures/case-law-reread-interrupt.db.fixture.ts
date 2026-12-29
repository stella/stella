import { panic, Result } from "better-result";
import { test } from "bun:test";
import { eq } from "drizzle-orm";
import * as v from "valibot";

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
import { createIngestionRoleScopedDb } from "@/api/tests/pglite-test-db";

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
const { cut, raw, run, source, store } = v.parse(
  v.pipe(
    v.string(),
    v.parseJson(),
    v.strictObject({
      cut: v.string(),
      raw: v.string(),
      run: v.pipe(v.string(), v.uuid()),
      source: v.pipe(v.string(), v.uuid()),
      store: v.string(),
    }),
  ),
  process.env["REREAD_TEST_CASE"],
);
const lost = 86;

// timeout: the parent ends this process; a busy machine starts it slowly.
test("interrupt a committed reread", async () => {
  configureS3ForTesting({ endpoint: store });
  const sourceId = toSafeId<"caseLawSource">(source);
  const runId = toSafeId<"caseLawRereadRun">(run);
  const stop = (step: string) => {
    if (step === cut) {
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
  const checkBoundary = async () => {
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
      panic("Missing item");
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
  };
  const worker = (handle: ScopedDb): ScopedDb => async (work) => {
    const value = await handle(work);
    await checkBoundary();
    return value;
  };
  const ctx = {
    sourceId,
    scopedDb: worker(createIngestionRoleScopedDb(db)),
    raw: async () =>
      await Promise.resolve(
        Result.ok(
          new TextEncoder().encode(raw),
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
  await runList(ctx, runId, { ...controls, maintenance: worker(scopedDb) });
  if (cut === "restore") {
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
}, 20_000);
