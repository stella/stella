import type {
  PublisherRequestGateImplementation,
  RegisteredPublisherGate,
} from "@stll/case-law-ingestion-core/publisher-request-gate-hook";

import type { listDeferredDocumentDrains } from "@/api/handlers/case-law/ingestion/adapters/deferred-document-processors";
import {
  readDecisionsByCelex,
  refreshEcjStoredFormex,
} from "@/api/handlers/case-law/ingestion/adapters/eu-ecj";
import { runListingCensus } from "@/api/handlers/case-law/ingestion/listing-census";
import { runIngestionPipeline } from "@/api/handlers/case-law/ingestion/pipeline";
import { runReconciliationWorkUnit } from "@/api/handlers/case-law/ingestion/reconciliation-engine";
import { reconcilePublisherRemovals } from "@/api/handlers/case-law/ingestion/removal-reconciliation";
import { listReconciliationSlice } from "@/api/handlers/case-law/ingestion/slice-listing";
import { runStandalonePublisherProbe } from "@/api/handlers/case-law/ingestion/standalone-publisher-probe";
import { runSoftLawIngestion } from "@/api/handlers/soft-law/ingestion";
import { syncSoftLaw } from "@/api/handlers/soft-law/sync";
import { fetchDecisionDocument } from "@/api/lib/legal-search/sk-document-backfill";

type ProcessDocument = ReturnType<
  ReturnType<typeof listDeferredDocumentDrains>[number]["createProcessor"]
>;

/** The arguments of a call that names everything but the gate. */
type WithoutGate<Run extends (options: never) => unknown> = Omit<
  Parameters<Run>[0],
  "publisherGate"
>;

// Planted wrong calls never run; their outcome is handed here so each call
// stays a single expression the compiler must reject.
const rejectedAtCompileTime = (_outcome: unknown) => undefined;

// Compile-only: this function is never invoked.
export const callsWithoutPublisherGate = async (options: {
  unregistered: PublisherRequestGateImplementation;
  pipeline: WithoutGate<typeof runIngestionPipeline>;
  census: WithoutGate<typeof runListingCensus>;
  slice: WithoutGate<typeof listReconciliationSlice>;
  reconciliation: WithoutGate<typeof runReconciliationWorkUnit>;
  removals: WithoutGate<typeof reconcilePublisherRemovals>;
  probe: WithoutGate<typeof runStandalonePublisherProbe<unknown>>;
  document: WithoutGate<typeof fetchDecisionDocument>;
  processDocument: ProcessDocument;
  deferred: WithoutGate<ProcessDocument>;
  named: WithoutGate<typeof readDecisionsByCelex>;
  formex: WithoutGate<typeof refreshEcjStoredFormex>;
  softLaw: WithoutGate<typeof runSoftLawIngestion>;
  softLawSync: WithoutGate<typeof syncSoftLaw>;
}) => {
  // @ts-expect-error The gate is required.
  rejectedAtCompileTime(await runIngestionPipeline(options.pipeline));
  // @ts-expect-error The gate is required.
  rejectedAtCompileTime(await runListingCensus(options.census));
  // @ts-expect-error The gate is required.
  rejectedAtCompileTime(await listReconciliationSlice(options.slice));
  rejectedAtCompileTime(
    // @ts-expect-error The gate is required.
    await runReconciliationWorkUnit(options.reconciliation),
  );
  // @ts-expect-error The gate is required.
  rejectedAtCompileTime(await reconcilePublisherRemovals(options.removals));
  // @ts-expect-error The gate is required.
  rejectedAtCompileTime(await runStandalonePublisherProbe(options.probe));
  // @ts-expect-error The gate is required.
  rejectedAtCompileTime(await fetchDecisionDocument(options.document));
  // @ts-expect-error The gate is required.
  rejectedAtCompileTime(await options.processDocument(options.deferred));
  // @ts-expect-error The gate is required.
  rejectedAtCompileTime(await readDecisionsByCelex(options.named));
  // @ts-expect-error The gate is required.
  rejectedAtCompileTime(await refreshEcjStoredFormex(options.formex));
  // @ts-expect-error The gate is required.
  rejectedAtCompileTime(await runSoftLawIngestion(options.softLaw));
  // @ts-expect-error The gate is required.
  rejectedAtCompileTime(await syncSoftLaw(options.softLawSync));
  rejectedAtCompileTime(
    await runListingCensus({
      ...options.census,
      // @ts-expect-error An implementation nobody registered is not a gate.
      publisherGate: options.unregistered,
    }),
  );
};

/** A call that hands the gate over compiles. */
export const callWithPublisherGate = async (
  census: WithoutGate<typeof runListingCensus>,
  publisherGate: RegisteredPublisherGate,
) => await runListingCensus({ ...census, publisherGate });
