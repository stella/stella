import { panic, Result } from "better-result";
import { inArray } from "drizzle-orm";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { caseLawDecisions } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { CASE_LAW_DOCUMENT_ROWS } from "@/api/lib/legal-search/case-law-raw-key-columns";
import {
  censusHeldPayload,
  PACKED_PAYLOADS,
  RAW_LAYOUT_ROW_OUTCOME,
} from "@/api/lib/legal-search/case-law-raw-layout";
import type { PackedPayloads } from "@/api/lib/legal-search/case-law-raw-layout";
import {
  documentRowPageQuery,
  visitPagedRows,
} from "@/api/lib/legal-search/case-law-raw-references";
import type { DocumentRow } from "@/api/lib/legal-search/case-law-raw-references";
import { parseCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import {
  caseLawRawPayloadOwner,
  legacyCaseLawRawPrefix,
  RAW_SOURCE_FAMILY,
} from "@/api/lib/legal-search/raw-source-storage";

/** A publisher document whose payload the legacy sweep cannot vouch for. */
export type RefusedHeldPayload = {
  holder: (typeof CASE_LAW_DOCUMENT_ROWS)[number]["holder"];
  /** The publisher document id. */
  id: string;
  detail: string;
};

type HeldPayload = Pick<DocumentRow, "contentType"> & { key: string };

type HeldPayloadRefusalOptions = {
  payload: HeldPayload;
  redactedAt: Date | null;
  packedPayloads: PackedPayloads;
  signal: AbortSignal;
};

/** Why one payload may need an object of the older layout, or null. */
const heldPayloadRefusal = async ({
  payload: { key, contentType },
  redactedAt,
  packedPayloads,
  signal,
}: HeldPayloadRefusalOptions): Promise<string | null> => {
  if (parseCorpusLocation(key).type === "packed") {
    return packedPayloads === PACKED_PAYLOADS.DELEGATED
      ? null
      : `${key} is in a pack, and may name files`;
  }
  const owner = caseLawRawPayloadOwner(key);
  if (owner === null) {
    return `${key} is no payload in a decision's prefix, named by its digest`;
  }
  const census = await Result.tryPromise({
    try: async () =>
      await censusHeldPayload({
        row: { id: owner.documentId, redactedAt },
        storedKey: key,
        contentType,
        owner: { family: RAW_SOURCE_FAMILY.CASE_LAW, ...owner },
        signal,
      }),
    catch: (cause) => cause,
  });
  if (Result.isError(census)) {
    return `${key} could not be read`;
  }
  const { outcome, detail } = census.value;
  return outcome === RAW_LAYOUT_ROW_OUTCOME.CURRENT
    ? null
    : (detail ?? panic("A refused payload has no reason"));
};

type CensusHeldPayloadsOptions = {
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  packedPayloads: PackedPayloads;
  /** Refused payloads to name at most; the census stops there. */
  limit: number;
  signal: AbortSignal;
};

export type HeldPayloadCensus = {
  /** Payloads opened or, in a pack, accounted for. */
  checked: number;
  refused: RefusedHeldPayload[];
};

/**
 * Account for the payloads that publisher documents hold beside the
 * decisions': each one a document of the source holds, and each one that lies
 * under the source, whichever source's document holds it.
 */
export const censusHeldPayloads = async ({
  scopedDb,
  sourceId,
  packedPayloads,
  limit,
  signal,
}: CensusHeldPayloadsOptions): Promise<HeldPayloadCensus> => {
  const prefix = legacyCaseLawRawPrefix(sourceId);
  const census: HeldPayloadCensus = { checked: 0, refused: [] };

  const readRedactions = async (keys: readonly string[]) => {
    const ids = new Set(
      keys.flatMap((key) => {
        const owner = caseLawRawPayloadOwner(key);
        return owner === null ? [] : [owner.documentId];
      }),
    );
    const rows =
      ids.size === 0
        ? []
        : await scopedDb(
            async (tx) =>
              await tx
                .select({
                  id: caseLawDecisions.id,
                  redactedAt: caseLawDecisions.redactedAt,
                })
                .from(caseLawDecisions)
                .where(inArray(caseLawDecisions.id, [...ids])),
          );
    return new Map(rows.map(({ id, redactedAt }) => [id, redactedAt]));
  };

  for (const documentRows of CASE_LAW_DOCUMENT_ROWS) {
    await visitPagedRows<DocumentRow>({
      readPage: async (options) =>
        await scopedDb(
          async (tx) => await documentRowPageQuery(tx, documentRows, options),
        ),
      visit: async (rows) => {
        const held = rows.flatMap((row) =>
          row.payloadKey !== null &&
          (row.sourceId === sourceId || row.payloadKey.startsWith(prefix))
            ? [
                {
                  id: row.sourceDocumentId,
                  key: row.payloadKey,
                  contentType: row.contentType,
                },
              ]
            : [],
        );
        const redactions = await readRedactions(held.map(({ key }) => key));
        for (const { id, ...payload } of held) {
          signal.throwIfAborted();
          if (census.refused.length >= limit) {
            return false;
          }
          const ownerId = caseLawRawPayloadOwner(payload.key)?.documentId;
          const refusal = await heldPayloadRefusal({
            payload,
            redactedAt:
              ownerId === undefined ? null : (redactions.get(ownerId) ?? null),
            packedPayloads,
            signal,
          });
          census.checked += 1;
          if (refusal !== null) {
            census.refused.push({
              holder: documentRows.holder,
              id,
              detail: refusal,
            });
          }
        }
        return true;
      },
    });
  }
  signal.throwIfAborted();
  return census;
};
