/**
 * Read a decision's passages back out of storage and address one by anchor id.
 *
 * Takes `{ documentId, anchorId }` per hit plus the decisions' payload pointers
 * and returns one result per request, in request order. The payload is chunked
 * with `chunkDocument`, so a returned passage is the passage that was indexed;
 * the anchor is a chunk's first block, so it names exactly one chunk.
 *
 * A passage from the plain-text fallback carries no anchor and is reported as
 * `unanchored` rather than located by position.
 */

import { and } from "drizzle-orm";

import { mapWithConcurrency } from "@stll/concurrency";
import type { DocumentAst } from "@stll/legal-ast/document-ast";
import { hasUsableAst } from "@stll/legal-ast/document-ast";
import type { EmptyAst } from "@stll/legal-ast/document-types";

import { publishedCaseLawDecisions } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { publishedDecisionAmong } from "@/api/lib/case-law/decision-id-read";
import { decisionTextShownSql } from "@/api/lib/case-law/decision-text-availability";
import {
  type CaseLawPayloadOwner,
  caseLawPayloadOwnerFromSelection,
  readAdmittedCaseLawAst,
  readAdmittedCaseLawText,
} from "@/api/lib/case-law/payload-read-admission";
import {
  decisionIdOf,
  resolvedDecisionIdsOf,
  resolveDecisionIds,
} from "@/api/lib/case-law/public-subject";
import { chunkDocument } from "@/api/lib/corpus-index/chunking";
import { readCorpusTombstones } from "@/api/lib/legal-search/corpus-reads";
import { readCorpusForRecovery } from "@/api/lib/legal-search/corpus-storage";
import { prefetchCorpusTombstones } from "@/api/lib/legal-search/corpus-tombstones";
import type { CorpusTombstoneReader } from "@/api/lib/legal-search/corpus-tombstones";
import { brandPersistedCaseLawDecisionId } from "@/api/lib/safe-id-boundaries";

/** Where the payload of the decision one hit opens lives. */
type CorpusPassagePointer = {
  /** The id the hit names. */
  documentId: string;
  /**
   * What an anchor of the hit takes in front of it in that payload: the place
   * of a row absorbed into the decision, empty for the decision itself.
   */
  anchorPrefix: string;
  owner: CaseLawPayloadOwner;
  textS3Key: string | null;
  astS3Key: string | null;
};

/** One hit, as the two fields the passage is addressed by. */
type CorpusPassageRequest = {
  documentId: string;
  /** The hit's `anchor_id`; null for a passage cut from unstructured text. */
  anchorId: string | null;
};

/** The passage, or why there is none. Every miss is a value, not a throw. */
export type CorpusPassageResult =
  | { status: "found"; documentId: string; seq: number; text: string }
  /** The hit carries no anchor, so no single passage is named. */
  | { status: "unanchored"; documentId: string }
  /** The decision is gone, or its payload pointer was never written. */
  | { status: "no_payload"; documentId: string }
  /** The document was read, but no passage of it starts at this anchor. */
  | { status: "anchor_not_found"; documentId: string; anchorId: string };

type PassageSelection =
  | { status: "found"; seq: number; text: string }
  | { status: "anchor_not_found" };

/** The passage of this payload that starts at `anchorId`. Pure. */
export const selectCorpusPassage = ({
  ast,
  text,
  anchorId,
}: {
  ast: DocumentAst | EmptyAst | null;
  text: string;
  anchorId: string;
}): PassageSelection => {
  const chunks = chunkDocument({
    ast: hasUsableAst(ast) ? ast : null,
    fallbackText: text,
  });
  const chunk = chunks.find((candidate) => candidate.anchorId === anchorId);
  return chunk === undefined
    ? { status: "anchor_not_found" }
    : { status: "found", seq: chunk.seq, text: chunk.text };
};

/** Payload pointers for the named decisions, in one statement. */
export const readCaseLawPassagePointersTx = async (
  tx: Transaction,
  documentIds: readonly string[],
): Promise<CorpusPassagePointer[]> => {
  if (documentIds.length === 0) {
    return [];
  }
  const resolutions = await resolveDecisionIds(
    tx,
    documentIds.map((id) => brandPersistedCaseLawDecisionId(id)),
  );
  const decisionIds = resolvedDecisionIdsOf(resolutions);
  const rows = await tx
    .select({
      decisionId: publishedCaseLawDecisions.id,
      textS3Key: publishedCaseLawDecisions.textS3Key,
      astS3Key: publishedCaseLawDecisions.astS3Key,
      updatedAt: publishedCaseLawDecisions.updatedAt,
    })
    .from(publishedCaseLawDecisions)
    // A decision whose text is not shown has no payload to read.
    .where(
      and(
        publishedDecisionAmong(decisionIds),
        decisionTextShownSql(publishedCaseLawDecisions),
      ),
    )
    .limit(decisionIds.length);
  const rowById = new Map(rows.map((row) => [row.decisionId, row]));
  return [...resolutions.values()].flatMap(
    ({ requestedId, decisionId, hop }) => {
      const row = rowById.get(decisionIdOf(decisionId));
      return row === undefined
        ? []
        : [
            {
              documentId: String(requestedId),
              anchorPrefix: hop?.anchorPrefix ?? "",
              owner: caseLawPayloadOwnerFromSelection({
                decisionId: row.decisionId,
                generation: row.updatedAt.toISOString(),
              }),
              textS3Key: row.textS3Key,
              astS3Key: row.astS3Key,
            },
          ];
    },
  );
};

/** The two payload reads, as a seam a test can fill with a fixture. */
export type CorpusPayloadSource = {
  readText: (storedKey: string, owner: CaseLawPayloadOwner) => Promise<string>;
  readAst: (
    storedKey: string,
    owner: CaseLawPayloadOwner,
  ) => Promise<DocumentAst | EmptyAst | null>;
};

/**
 * The same payload source, with the denial list fetched once for every
 * address this request is about to read. Each read would otherwise ask the
 * tombstone table for its own address, which is a query per member.
 */
const hydratingPayloadSource = async (
  pointers: readonly CorpusPassagePointer[],
  read: CorpusTombstoneReader,
): Promise<CorpusPayloadSource> => {
  const readTombstones = await prefetchCorpusTombstones(
    pointers.flatMap(({ textS3Key, astS3Key }) =>
      [textS3Key, astS3Key].filter((key): key is string => key !== null),
    ),
    read,
  );
  return {
    readText: async (storedKey, owner) =>
      await readAdmittedCaseLawText(owner, storedKey, { readTombstones }),
    readAst: async (storedKey, owner) => {
      const { decisionId: documentId } = owner;
      return (
        await readCorpusForRecovery({
          documentId,
          read: async () =>
            await readAdmittedCaseLawAst(owner, storedKey, {
              readTombstones,
              report: { documentId },
            }),
        })
      ).unwrapOr(null);
    },
  };
};

/** Payload reads in flight at once, over the whole request list. */
const PAYLOAD_READ_CONCURRENCY = 8;

type ReadCorpusPassagesOptions = {
  requests: readonly CorpusPassageRequest[];
  pointers: readonly CorpusPassagePointer[];
  source?: CorpusPayloadSource;
  concurrency?: number;
  /** Test seam; production asks this deployment's denial table. */
  readTombstones?: CorpusTombstoneReader;
};

/** A decision's payload, as the chunker takes it. */
type DecisionPayload = { ast: DocumentAst | EmptyAst | null; text: string };

type LoadedPayload = DecisionPayload &
  Pick<CorpusPassagePointer, "anchorPrefix">;

/** Both halves of one decision's payload; no AST pointer means no AST. */
const loadPayload = async ({
  source,
  textKey,
  astKey,
  owner,
}: {
  source: CorpusPayloadSource;
  textKey: string;
  astKey: string | null;
  owner: CaseLawPayloadOwner;
}): Promise<DecisionPayload> => {
  const [text, ast] = await Promise.all([
    source.readText(textKey, owner),
    astKey === null ? null : source.readAst(astKey, owner),
  ]);
  return { text, ast };
};

/**
 * One result per request, in request order. Each document's payload is read
 * once however many requests name it, and the reads run `concurrency` at a
 * time rather than one after another.
 */
export const readCorpusPassages = async ({
  requests,
  pointers,
  source,
  concurrency = PAYLOAD_READ_CONCURRENCY,
  readTombstones = readCorpusTombstones,
}: ReadCorpusPassagesOptions): Promise<CorpusPassageResult[]> => {
  const pointerById = new Map(
    pointers.map((pointer) => [pointer.documentId, pointer]),
  );
  const wanted = [
    ...new Set(
      requests
        .filter(({ anchorId }) => anchorId !== null)
        .map(({ documentId }) => documentId),
    ),
  ];
  // One denial lookup for the whole request, rather than one per member, and
  // over the payloads this request will actually read. A request that reads
  // none — no hits, or only hits that carry no anchor — asks nothing, so it
  // cannot fail on a query it has no use for.
  const payloadSource =
    source ??
    (await hydratingPayloadSource(
      wanted.flatMap((documentId) => {
        const pointer = pointerById.get(documentId);
        return pointer === undefined ? [] : [pointer];
      }),
      readTombstones,
    ));
  const loaded = await mapWithConcurrency({
    items: wanted,
    limit: concurrency,
    operation: async (documentId): Promise<LoadedPayload | null> => {
      const pointer = pointerById.get(documentId);
      const textKey = pointer?.textS3Key ?? null;
      return pointer === undefined || textKey === null
        ? null
        : {
            anchorPrefix: pointer.anchorPrefix,
            ...(await loadPayload({
              source: payloadSource,
              textKey,
              astKey: pointer.astS3Key,
              owner: pointer.owner,
            })),
          };
    },
  });
  // `mapWithConcurrency` answers in input order, so index maps back to id.
  const payloads = new Map(
    wanted.map((documentId, index) => [documentId, loaded.at(index) ?? null]),
  );

  return requests.map(({ documentId, anchorId }): CorpusPassageResult => {
    if (anchorId === null) {
      return { status: "unanchored", documentId };
    }
    const payload = payloads.get(documentId) ?? null;
    if (payload === null) {
      return { status: "no_payload", documentId };
    }
    const selected = selectCorpusPassage({
      ast: payload.ast,
      text: payload.text,
      anchorId: `${payload.anchorPrefix}${anchorId}`,
    });
    return selected.status === "found"
      ? { status: "found", documentId, seq: selected.seq, text: selected.text }
      : { status: "anchor_not_found", documentId, anchorId };
  });
};
