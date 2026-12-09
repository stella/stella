import { panic } from "better-result";

import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";

import type {
  BulkDecisionRecord,
  BulkQuarantineRecord,
} from "@/api/handlers/case-law/ingestion/bulk-transform/contract";
import { BULK_TRANSFORM_CONTRACT_VERSION } from "@/api/handlers/case-law/ingestion/bulk-transform/contract";
import { classifyObservation } from "@/api/handlers/case-law/ingestion/pipeline/decision-existing";
import {
  observeDecision,
  persistedSourceDocumentIdOf,
} from "@/api/handlers/case-law/ingestion/pipeline/decision-identity";
import {
  planDecisionProjection,
  storedDocumentQuality,
} from "@/api/handlers/case-law/ingestion/pipeline/decision-plan";
import { storedArtifactPartPresence } from "@/api/handlers/case-law/ingestion/pipeline/decision-raw";
import { planDecisionReviews } from "@/api/handlers/case-law/ingestion/pipeline/decision-reviews";
import { newDecisionRowColumns } from "@/api/handlers/case-law/ingestion/pipeline/decision-row-columns";
import { sourceContractForAdapter } from "@/api/handlers/case-law/ingestion/pipeline/source-contract";
import type { SafeId } from "@/api/lib/branded-types";
import {
  corpusContentHash,
  payloadCarriesDocument,
} from "@/api/lib/legal-search/corpus-content-hash";
import type { PackMemberKind } from "@/api/lib/legal-search/corpus-pack";
import {
  corpusPayloadFrames,
  fulltextBytesOf,
} from "@/api/lib/legal-search/corpus-payload-frames";
import { caseLawCanonicalPayload } from "@/api/lib/legal-search/decision-payload";

/** A member's bytes before the shard writer gives them a place. */
export type PlannedMember<Kind extends string = string> = {
  kind: Kind;
  bytes: Uint8Array;
};

type PlannedRaw = { contentType: string; member: PlannedMember<"raw"> };

export type PlannedBulkDecision =
  | {
      type: "admitted";
      record: Omit<BulkDecisionRecord, "raw" | "payload"> & {
        raw: PlannedRaw;
        payload: {
          contentHash: string;
          fulltextBytes: number | null;
          members: PlannedMember<PackMemberKind>[];
        } | null;
      };
    }
  | {
      type: "quarantined";
      record: Omit<BulkQuarantineRecord, "raw"> & { raw: PlannedRaw | null };
    };

type PlanBulkDecisionOptions = {
  adapterKey: string;
  /** The source's row in the store the load writes to. */
  sourceId: SafeId<"caseLawSource">;
  /** The adapter's mapping of one publisher record, as the online path maps it. */
  result: IngestionResult;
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
  result,
}: PlanBulkDecisionOptions): Promise<PlannedBulkDecision> => {
  const contract = sourceContractForAdapter(adapterKey);
  const raw = plannedRaw(result);
  const quarantine = (
    stage: BulkQuarantineRecord["stage"],
    error: { _tag: string; message: string },
  ): PlannedBulkDecision => ({
    type: "quarantined",
    record: {
      contractVersion: BULK_TRANSFORM_CONTRACT_VERSION,
      sourceKey: adapterKey,
      sourceDocumentId: result.sourceDocumentId ?? null,
      stage,
      reason: error._tag,
      message: error.message,
      raw,
    },
  });
  if (raw === null) {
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

  const projected = planDecisionProjection({
    languageIdentity: contract.languageIdentity,
    metadataUrlSchema: contract.metadataUrlSchema,
    result: observed,
    sourceId,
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
  const shape = classifyObservation({ result: observed, existing: undefined });
  const frames = payloadCarriesDocument(payload)
    ? await corpusPayloadFrames(payload)
    : null;

  return {
    type: "admitted",
    record: {
      contractVersion: BULK_TRANSFORM_CONTRACT_VERSION,
      sourceKey: adapterKey,
      sourceDocumentId: observed.sourceDocumentId,
      row: newDecisionRowColumns({
        result: observed,
        persistedSourceDocumentId: persistedSourceDocumentIdOf({
          observed,
          existing: undefined,
          adoptedByEcli: false,
        }).persistedSourceDocumentId,
        persistedDecisionDate,
        storageIdentity,
        sourceFingerprintVersion: contract.sourceFingerprintVersion,
        shape,
        plan: { docketColumns, languageGroupKey, preparedMetadata },
        rawArtifact: {
          sourceRawContentType: raw.contentType,
          partPresence: storedArtifactPartPresence(observed, raw.contentType),
        },
      }),
      raw,
      payload:
        frames === null
          ? null
          : {
              contentHash: corpusContentHash(payload),
              fulltextBytes: fulltextBytesOf(payload.text),
              members: [
                { kind: "text", bytes: frames.text },
                { kind: "sections", bytes: frames.sections },
                { kind: "ast", bytes: frames.ast },
              ],
            },
      ...(warnings === undefined ? {} : { extractionWarnings: warnings }),
      identifierRows,
      citations,
      ...(observed.judges === undefined
        ? {}
        : { judges: [...observed.judges] }),
      parseProof: {
        ...(observed.sharedTextRuleEvidence === undefined
          ? {}
          : { sharedTextRuleEvidence: observed.sharedTextRuleEvidence }),
      },
    },
  };
};
