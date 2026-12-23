/**
 * Count publisher metadata conflicts in one stored regional-court page.
 * Pass the receipt's nextAfter as --after to resume. Each kind counts a
 * decision once, even if several of its publisher fields conflict.
 */
import { parseArgs } from "node:util";
import * as v from "valibot";

import { PUBLISHER_METADATA_CONFLICT_KINDS } from "@stll/api-contract/case-law-publisher-metadata-conflicts";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import { runScriptWithErrorOutput } from "@stll/errors/script-error";

import { openCaseLawReadOnlySession } from "@/api/lib/case-law/maintenance-lane";
import { brandPersistedCaseLawDecisionId } from "@/api/lib/safe-id-boundaries";

const PAGE_TIMEOUT_MS = 120_000;
const READ_TIMEOUT_MS = 5000;

await runScriptWithErrorOutput(async () => {
  const { values } = parseArgs({ options: { after: { type: "string" } } });
  const after =
    values.after === undefined
      ? undefined
      : brandPersistedCaseLawDecisionId(
          v.parse(v.pipe(v.string(), v.uuid()), values.after),
        );
  const signal = AbortSignal.timeout(PAGE_TIMEOUT_MS);
  const { ingestionDb } = await openCaseLawReadOnlySession({
    reads: "interactive",
    boundedRead: {
      signal,
      laneWaitMs: READ_TIMEOUT_MS,
      statementTimeoutMs: READ_TIMEOUT_MS,
      transactionTimeoutMs: 2 * READ_TIMEOUT_MS,
      idleInTransactionTimeoutMs: READ_TIMEOUT_MS,
      lockTimeoutMs: 1000,
    },
  });
  const { readSourceRawCensusPage } =
    await import("@/api/lib/case-law/corpus-ast-census");
  const { inspectCzRegionalPublisherMetadata } =
    await import("@/api/handlers/case-law/ingestion/adapters/cz-regional");
  const { observations, nextAfter } = await readSourceRawCensusPage({
    ingestionDb,
    sourceKey: ADAPTER_KEYS.CZ_REGIONAL,
    after,
    signal,
    inspect: inspectCzRegionalPublisherMetadata,
  });
  const evaluated = observations
    .flatMap((row) => (row.type === "inspected" ? [row.inspection] : []))
    .filter((inspection) => inspection.type === "evaluated");
  const affected = evaluated.filter(({ conflicts }) => conflicts.length > 0);
  const byKind = Object.fromEntries(
    PUBLISHER_METADATA_CONFLICT_KINDS.map((kind) => [
      kind,
      affected.filter(({ conflicts }) =>
        conflicts.some((conflict) => conflict.kind === kind),
      ).length,
    ]),
  );
  const skipped = {
    legacyRaw: observations.filter(({ type }) => type === "legacyRaw").length,
    noPayload: observations.filter(({ type }) => type === "noPayload").length,
    withheld: observations.filter(({ type }) => type === "withheld").length,
    unreadable: observations.filter(({ type }) => type === "unreadable").length,
    invalidOrIncompleteEnvelope: observations.filter(
      (row) => row.type === "inspected" && row.inspection.type === "unassessed",
    ).length,
  };
  process.stdout.write(
    `${JSON.stringify({
      scanned: observations.length,
      evaluated: evaluated.length,
      affected: affected.length,
      byKind,
      skipped,
      nextAfter,
    })}\n`,
  );
  process.exit(0);
});
