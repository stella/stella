import { panic } from "better-result";

import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";
import { SHARED_TEXT_RULE_CURRENT_VERSIONS } from "@stll/case-law-ingestion-core/shared-text-rule-identity";

import type {
  BULK_REASONS,
  BulkCourt,
  BulkDecisionRecord,
  BulkPackMember,
  BulkQuarantineRecord,
} from "@/api/handlers/case-law/ingestion/bulk-transform/contract";
import { BULK_TRANSFORM_CONTRACT_VERSION } from "@/api/handlers/case-law/ingestion/bulk-transform/contract";
import type { KnownCitationSourceKey } from "@/api/handlers/case-law/ingestion/citation-extractor";
import {
  observeDecision,
  persistedSourceDocumentIdOf,
} from "@/api/handlers/case-law/ingestion/pipeline/decision-identity";
import {
  planDecisionProjection,
  storedDocumentQuality,
} from "@/api/handlers/case-law/ingestion/pipeline/decision-projection";
import { newDecisionRowColumns } from "@/api/handlers/case-law/ingestion/pipeline/decision-row-columns";
import { classifyObservation } from "@/api/handlers/case-law/ingestion/pipeline/observation-shape";
import { storedArtifactPartPresence } from "@/api/handlers/case-law/ingestion/pipeline/raw-part-presence";
import { sourceContractForAdapter } from "@/api/handlers/case-law/ingestion/pipeline/source-contract";
import { planDecisionReviews } from "@/api/handlers/case-law/ingestion/review-extractors";
import { composeDecisionWithSupplements } from "@/api/handlers/case-law/ingestion/supplement-composition";
import type { SafeId } from "@/api/lib/branded-types";
import { corpusContentHash } from "@/api/lib/legal-search/corpus-content-hash";
import {
  corpusPayloadFrames,
  fulltextBytesOf,
} from "@/api/lib/legal-search/corpus-payload-frames";
import { payloadCarriesDocument } from "@/api/lib/legal-search/decision-body-state";
import { caseLawCanonicalPayload } from "@/api/lib/legal-search/decision-payload";

/** A member's bytes before the shard writer gives them a place. */
type PlannedMember<Kind extends string = string> = {
  kind: Kind;
  bytes: Uint8Array;
};

type PlannedRaw = { contentType: string; member: PlannedMember<"raw"> };

export type PlannedBulkDecision =
  | {
      type: "admitted";
      record: Omit<BulkDecisionRecord, "raw" | "payload"> & {
        raw: PlannedRaw;
        payload:
          | Extract<BulkDecisionRecord["payload"], { type: "inline" }>
          | {
              type: "corpus";
              contentHash: string;
              fulltextBytes: number | null;
              members: PlannedMember<BulkPackMember["kind"]>[];
            };
      };
    }
  | {
      type: "quarantined";
      record: Omit<BulkQuarantineRecord, "raw"> & { raw: PlannedRaw };
    };

type PlanBulkDecisionOptions = {
  court: BulkCourt;
  adapterKey: KnownCitationSourceKey;
  /** The source's row in the store the load writes to. */
  sourceId: SafeId<"caseLawSource">;
  /** The adapter's mapping of one publisher record, as the online path maps it. */
  result: IngestionResult;
  refusalRaw: () => PlannedRaw;
};

const textEncoder = new TextEncoder();

/** The raw envelope as the online raw write stores it (`planSourceRawPayload`). */
const plannedRaw = (result: IngestionResult): PlannedRaw | null => {
  if (Object.keys(result.sourceRawObjects ?? {}).length > 0) {
    return panic(
      "A bulk source names no publisher files beside its raw envelope",
    );
  }
  const bytes =
    result.sourceRawBytes ??
    (result.sourceRaw === undefined
      ? undefined
      : textEncoder.encode(result.sourceRaw));
  return bytes === undefined
    ? null
    : {
        contentType: result.sourceRawContentType ?? "text/plain",
        member: { kind: "raw", bytes },
      };
};

/**
 * Plan one decision a bulk load inserts as new, offline.
 *
 * Every step is the online write's own planner, given what a new decision
 * gives it: no stored row, no supplements, no stored payload. What the
 * store alone decides (row id, slug, observation order, the raw object's
 * key, pack addresses, citation resolution) is left to the loader.
 */
export const planBulkDecision = async ({
  adapterKey,
  sourceId,
  court,
  result,
  refusalRaw,
}: PlanBulkDecisionOptions): Promise<PlannedBulkDecision> => {
  const contract = sourceContractForAdapter(adapterKey);
  // Both depend on what the store holds (a stored date, a held decision to
  // attach to); a source that declares either is not planned offline.
  if (
    contract.datePolicy !== undefined ||
    contract.heldDecisionAttachment !== null
  ) {
    return panic(
      `${adapterKey} declares a date policy or held-decision attachment, which a bulk plan cannot apply`,
    );
  }
  const quarantine = <S extends keyof typeof BULK_REASONS>(
    stage: S,
    error: { _tag: (typeof BULK_REASONS)[S][number]; message: string },
  ): PlannedBulkDecision => ({
    type: "quarantined",
    record: {
      contractVersion: BULK_TRANSFORM_CONTRACT_VERSION,
      sourceKey: adapterKey,
      sourceDocumentId: result.sourceDocumentId ?? null,
      court,
      stage,
      reason: error._tag,
      message: error.message,
      raw: refusalRaw(),
    },
  });
  if (plannedRaw(result) === null) {
    return quarantine("map", {
      _tag: "BulkDecisionWithoutRawEnvelope",
      message: "The record maps to a decision with no raw envelope to store",
    });
  }

  const observation = observeDecision({
    input: result,
    sourceId,
    metadataUrlSchema: contract.metadataUrlSchema,
  });
  if (observation.isErr()) {
    return quarantine("observe", observation.error);
  }
  const { observed, persistedDecisionDate, storageIdentity } =
    observation.value;
  // A bulk source names every decision by the publisher's id; identity by
  // fallback key needs the store, which an offline plan never asks.
  if (storageIdentity.type !== "document" || !observed.sourceDocumentId) {
    return quarantine("identity", {
      _tag: "BulkDecisionWithoutPublisherId",
      message: `Storage identity ${storageIdentity.type} needs the store`,
    });
  }
  // A new decision takes in no supplements; composed as online all the same,
  // so the result every later step reads is the one the online write reads.
  const composed = composeDecisionWithSupplements({
    judgment: observed,
    supplements: [],
    metadataUrlSchema: contract.metadataUrlSchema,
  });
  // The online raw write stores the composed observation's envelope.
  const storedRaw = plannedRaw(composed);
  if (storedRaw === null) {
    return quarantine("observe", {
      _tag: "BulkDecisionWithoutRawEnvelope",
      message: "The observation carries no raw envelope to store",
    });
  }

  const projected = planDecisionProjection({
    languageIdentity: contract.languageIdentity,
    metadataUrlSchema: contract.metadataUrlSchema,
    result: composed,
    sourceId,
    sourceKey: adapterKey,
  });
  if (projected.isErr()) {
    return quarantine("plan", projected.error);
  }
  const {
    citations,
    docketColumns,
    identifierRows,
    languageGroupKey,
    preparedMetadata,
    preparedResult,
    sections,
  } = projected.value;
  // Appeal reviews are planned for one jurisdiction; a bulk source outside
  // it records none, and one inside it would need the review writer here.
  if (
    planDecisionReviews({
      country: preparedResult.country,
      sections,
      metadata: preparedResult.metadata,
    }) !== null
  ) {
    return panic("A bulk source plans no appeal reviews");
  }

  const canonical = caseLawCanonicalPayload(preparedResult);
  if (canonical.isErr()) {
    return quarantine("payload", canonical.error);
  }
  const payload = canonical.value;
  const { warnings } = storedDocumentQuality({
    result: preparedResult,
    payload,
    sourceId,
    preserveStoredDocument: false,
    pendingMirrorPayload: null,
  });
  const shape = classifyObservation({ result: composed, existing: undefined });
  const fulltextBytes = fulltextBytesOf(payload.text);
  let plannedPayload: Extract<
    PlannedBulkDecision,
    { type: "admitted" }
  >["record"]["payload"];
  if (payloadCarriesDocument(payload)) {
    const frames = await corpusPayloadFrames(payload);
    plannedPayload = {
      type: "corpus",
      contentHash: corpusContentHash(payload),
      fulltextBytes,
      members: [
        { kind: "text", bytes: frames.text },
        { kind: "sections", bytes: frames.sections },
        { kind: "ast", bytes: frames.ast },
      ],
    };
  } else {
    // A payload with no document settles in the row's own columns, with
    // no corpus pointers (`planCorpusPayload`'s postgres-only plan).
    plannedPayload = {
      type: "inline",
      text: payload.text,
      sections: payload.sections,
      ast: payload.ast,
      fulltextBytes,
    };
  }

  const columns = newDecisionRowColumns({
    result: composed,
    persistedSourceDocumentId: persistedSourceDocumentIdOf({
      observed: composed,
      existing: undefined,
      adoptedByEcli: false,
    }).persistedSourceDocumentId,
    persistedDecisionDate,
    storageIdentity,
    sourceFingerprintVersion: contract.sourceFingerprintVersion,
    shape,
    plan: { docketColumns, languageGroupKey, preparedMetadata },
    rawArtifact: {
      sourceRawContentType: storedRaw.contentType,
      partPresence: storedArtifactPartPresence(composed, storedRaw.contentType),
    },
  });
  // Identity was checked to be the publisher's id above, so the row keeps
  // that id and the fallback owner records no identity of its own.
  if (
    columns.fallbackIdentityKey !== null ||
    columns.fallbackCohortKey !== null ||
    columns.sourceDocumentId === undefined
  ) {
    return panic(
      "A publisher-identified decision keeps its id and no fallback identity",
    );
  }

  return {
    type: "admitted",
    record: {
      contractVersion: BULK_TRANSFORM_CONTRACT_VERSION,
      sourceKey: adapterKey,
      sourceDocumentId: observed.sourceDocumentId,
      row: { ...columns, sourceDocumentId: columns.sourceDocumentId },
      raw: storedRaw,
      payload: plannedPayload,
      ...(warnings === undefined ? {} : { extractionWarnings: warnings }),
      identifierRows,
      citations,
      ...(composed.judges === undefined
        ? {}
        : { judges: [...composed.judges] }),
      parseProof: {
        sharedTextRuleVersions: { ...SHARED_TEXT_RULE_CURRENT_VERSIONS },
        ...(composed.sharedTextRuleEvidence === undefined
          ? {}
          : { sharedTextRuleEvidence: composed.sharedTextRuleEvidence }),
      },
    },
  };
};
