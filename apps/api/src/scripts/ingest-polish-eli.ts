import { panic } from "better-result";
import { and, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import { apiDateSchema } from "@stll/api-contract/api-date";
import { LEGISLATION_IDENTITY_MODES } from "@stll/api-contract/legislation-expression";
import { runScriptWithErrorOutput } from "@stll/errors/script-error";

import { legislationDocuments, legislationSources } from "@/api/db/schema";
import { runLegislationIngestion } from "@/api/handlers/legislation/ingestion";
import { getLegislationAdapter } from "@/api/handlers/legislation/ingestion/adapter-registry";
import { polishEliId } from "@/api/handlers/legislation/ingestion/adapters/pl-eli";
import { createSafeId } from "@/api/lib/branded-types";
import { getCaseLawIngestionDb } from "@/api/lib/case-law-ingestion-db";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { openMaintenanceDb } from "@/api/lib/db/maintenance-db";
import { readBounded } from "@/api/lib/db/read-bounded";
import { PL_ELI } from "@/api/lib/legal-search/legislation-ingestion-types";
import {
  eligibleExpression,
  legislationVersionRef,
  opensOn,
} from "@/api/lib/legal-search/legislation-validity-window";
import {
  readVersionText,
  versionTextColumns,
} from "@/api/lib/legal-search/legislation-version-blocks";
import { writeWorkerStdout } from "@/api/lib/subprocess";

const starterWorks = ["DU/1964/93", "DU/1964/296"];

await runScriptWithErrorOutput(async () => {
  const [mode, work, day] = v.parse(
    v.union([
      v.strictTuple([v.literal("register")]),
      v.strictTuple([v.literal("sync")]),
      v.strictTuple([v.literal("list"), polishEliId]),
      v.strictTuple([v.literal("read"), polishEliId, apiDateSchema]),
    ]),
    process.argv.slice(2),
  );
  const adapter = getLegislationAdapter(PL_ELI);
  if (!adapter) {
    return panic("Missing Sejm adapter");
  }
  if (mode === "register") {
    // Never replace an existing operator's work selection or rights decision.
    await withAggregateTransaction(
      openMaintenanceDb({ readOnly: false }),
      async (tx) => {
        await tx
          .insert(legislationSources)
          .values({
            id: createSafeId<"legislationSource">(),
            adapterKey: PL_ELI,
            name: adapter.name,
            identityMode: LEGISLATION_IDENTITY_MODES.publisher,
            expressionNamespace: PL_ELI,
            config: { works: starterWorks },
            descriptor: {
              license: "restricted",
              attribution: "Sejm RP – ELI",
              allowsRedistribution: false,
              allowsDerivedAi: false,
            },
          })
          .onConflictDoNothing({ target: legislationSources.adapterKey });
      },
    );
    return;
  }
  const scopedDb = getCaseLawIngestionDb();
  const [source] = await scopedDb(
    async (tx) =>
      await tx
        .select()
        .from(legislationSources)
        .where(eq(legislationSources.adapterKey, PL_ELI))
        .limit(1),
  );
  if (
    !source?.enabled ||
    source.descriptor === null ||
    source.expressionNamespace !== PL_ELI ||
    source.identityMode !== LEGISLATION_IDENTITY_MODES.publisher
  ) {
    return panic(
      "Expected an enabled pl-eli publisher-expression source with a descriptor and pl-eli namespace",
    );
  }
  if (mode === "list" || mode === "read") {
    const matchesWork = and(
      eq(legislationDocuments.sourceId, source.id),
      eq(legislationDocuments.eli, `/eli/pl/${work}`),
      eq(legislationDocuments.language, "pl"),
      eligibleExpression(legislationVersionRef(legislationDocuments)),
    );
    if (mode === "list") {
      const history = await scopedDb(
        async (tx) =>
          await readBounded(
            tx
              .select({
                day: legislationDocuments.versionValidFrom,
                publisherId: legislationDocuments.publisherExpressionId,
                sourceUrl: legislationDocuments.sourceUrl,
                documentUrl: legislationDocuments.documentUrl,
              })
              .from(legislationDocuments)
              .where(matchesWork)
              .orderBy(
                legislationDocuments.versionValidFrom,
                legislationDocuments.publisherExpressionId,
              ),
            500,
          ),
      );
      if (history.type === "overflow") {
        return panic("ELI history exceeds 500 entries");
      }
      await writeWorkerStdout(
        `${JSON.stringify({ work, snapshots: history.rows })}\n`,
      );
      return;
    }
    const rows = await scopedDb(
      async (tx) =>
        await tx
          .select({
            id: legislationDocuments.id,
            title: legislationDocuments.title,
            documentUrl: legislationDocuments.documentUrl,
            ...versionTextColumns(),
          })
          .from(legislationDocuments)
          .where(
            and(
              matchesWork,
              opensOn(
                legislationVersionRef(legislationDocuments),
                sql`${day}::date`,
              ),
            ),
          )
          .limit(2),
    );
    const row = rows.at(0);
    if (!row || rows.length !== 1) {
      return panic("No unique Sejm snapshot attested on that day");
    }
    const text = await readVersionText({
      row,
      legislationDb: scopedDb,
      step: "pl-eli.read",
      surface: "identity",
      readFallback: () => row.fulltext,
    });
    if (!text) {
      return panic("Sejm snapshot text unavailable");
    }
    await writeWorkerStdout(
      `${JSON.stringify({ work, day, title: row.title, documentUrl: row.documentUrl, text })}\n`,
    );
    return;
  }
  const result = await runLegislationIngestion({
    adapter,
    scopedDb,
    source: {
      id: source.id,
      syncCursor: source.syncCursor,
      config: source.config ?? undefined,
    },
    signal: AbortSignal.timeout(600_000),
  });
  await writeWorkerStdout(`${JSON.stringify(result)}\n`);
  if (
    result.pageFailure !== null ||
    result.inserted + result.skipped === 0 ||
    result.countryRefreshRefused > 0
  ) {
    process.exitCode = 1;
  }
});

process.exit(process.exitCode ?? 0);
