import { panic } from "better-result";
import { eq } from "drizzle-orm";

import {
  ADAPTER_MANIFESTS,
  DECISION_LANGUAGE_IDENTITY,
  type DecisionLanguageIdentity,
  IMPORT_SOURCE_MANIFESTS,
  STATED_ECLI_IDENTITY,
  type StatedEcliIdentity,
} from "@stll/case-law-ingestion-core/adapter-manifest";
import {
  IMPORT_SOURCE_KEYS,
  type ImportSourceKey,
  SOURCE_FINGERPRINT_VERSIONS,
} from "@stll/case-law-ingestion-core/ingestion-constants";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { caseLawSources } from "@/api/db/schema";
import { huBhgyDatePolicy } from "@/api/handlers/case-law/ingestion/adapters/hu-bhgy-date-policy";
import { metadataUrlSchemaForAdapter } from "@/api/handlers/case-law/ingestion/metadata-url-schemas";
import type { SourceDatePolicy } from "@/api/handlers/case-law/ingestion/pipeline/source-date-policy";
import {
  type SourceRetention,
  sourceRetentionForAdapter,
} from "@/api/handlers/case-law/ingestion/retention/retention-sources";
import type { SafeId } from "@/api/lib/branded-types";
import {
  type HeldDecisionAttachment,
  heldDecisionAttachmentForAdapter,
} from "@/api/lib/legal-search/held-decision-attachment";
import { sourceRegistryMembership } from "@/api/lib/legal-search/source-registry-membership";

/** What the pipeline reads off a source's declarations for each decision. */
export type SourceContract = {
  /** The source's registry key; names the source in telemetry. */
  adapterKey: string;
  datePolicy?: SourceDatePolicy;
  metadataUrlSchema: unknown;
  sourceFingerprintVersion: number;
  statedEcliIdentity: StatedEcliIdentity;
  /** What makes two of the source's rows language versions of one decision. */
  languageIdentity: DecisionLanguageIdentity;
  retention: SourceRetention;
  /** Whether this source's records may enrich a decision another source holds. */
  heldDecisionAttachment: HeldDecisionAttachment<string> | null;
};

const isImportSourceKey = (key: string): key is ImportSourceKey =>
  Object.values(IMPORT_SOURCE_KEYS).some((candidate) => candidate === key);

const statedEcliIdentityForAdapter = (
  adapterKey: string,
): StatedEcliIdentity => {
  const membership = sourceRegistryMembership(adapterKey);
  if (membership.type === "registered") {
    return ADAPTER_MANIFESTS[membership.adapterKey].statedEcliIdentity;
  }
  if (isImportSourceKey(adapterKey)) {
    return IMPORT_SOURCE_MANIFESTS[adapterKey].statedEcliIdentity;
  }
  // A seeded source no adapter was written for: nothing vouches for its
  // ECLIs, so an unknown publisher id stays a new decision.
  return STATED_ECLI_IDENTITY.NONE;
};

/** The language identity the source declares in its manifest. */
export const languageIdentityForAdapter = (
  adapterKey: string,
): DecisionLanguageIdentity => {
  const membership = sourceRegistryMembership(adapterKey);
  if (membership.type === "registered") {
    return ADAPTER_MANIFESTS[membership.adapterKey].languageIdentity;
  }
  if (isImportSourceKey(adapterKey)) {
    return IMPORT_SOURCE_MANIFESTS[adapterKey].languageIdentity;
  }
  // A seeded source no adapter was written for groups its rows by ECLI or
  // docket, as the seeded Czech and Slovak fixtures are written.
  return DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET;
};

/** Callers carry the adapter identity; metadata values never select their own contract. */
export const sourceContractForAdapter = (
  adapterKey: string,
): SourceContract => {
  const membership = sourceRegistryMembership(adapterKey);
  let sourceFingerprintVersion = 0;
  if (membership.type === "registered") {
    sourceFingerprintVersion =
      SOURCE_FINGERPRINT_VERSIONS[membership.adapterKey];
  } else if (isImportSourceKey(adapterKey)) {
    sourceFingerprintVersion = SOURCE_FINGERPRINT_VERSIONS[adapterKey];
  }
  return {
    adapterKey,
    ...(adapterKey === "hu-bhgy" ? { datePolicy: huBhgyDatePolicy } : {}),
    metadataUrlSchema: metadataUrlSchemaForAdapter(adapterKey),
    sourceFingerprintVersion,
    statedEcliIdentity: statedEcliIdentityForAdapter(adapterKey),
    languageIdentity: languageIdentityForAdapter(adapterKey),
    retention: sourceRetentionForAdapter(adapterKey),
    heldDecisionAttachment: heldDecisionAttachmentForAdapter(adapterKey),
  };
};

/** Both pipeline entries classify metadata from the persisted source, before any text projection. */
export const readSourceContract = async (
  sourceId: SafeId<"caseLawSource">,
  scopedDb: ScopedDb,
): Promise<SourceContract> => {
  const source = (
    await scopedDb(
      async (tx) =>
        await tx
          .select({ adapterKey: caseLawSources.adapterKey })
          .from(caseLawSources)
          .where(eq(caseLawSources.id, sourceId))
          .limit(1),
    )
  ).at(0);
  if (source === undefined) {
    return panic(
      `Cannot classify ingestion metadata: source ${sourceId} is absent`,
    );
  }
  return sourceContractForAdapter(source.adapterKey);
};

/** Cache belongs to one pipeline run; persisted source changes are read on the next run. */
export const createSourceContractResolver = (scopedDb: ScopedDb) => {
  const contracts = new Map<SafeId<"caseLawSource">, Promise<SourceContract>>();
  return async (sourceId: SafeId<"caseLawSource">) => {
    const cached = contracts.get(sourceId);
    if (cached !== undefined) {
      return await cached;
    }
    const pending = readSourceContract(sourceId, scopedDb);
    contracts.set(sourceId, pending);
    return await pending;
  };
};

export type SourceContractResolver = ReturnType<
  typeof createSourceContractResolver
>;
