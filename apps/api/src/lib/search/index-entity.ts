import { panic, Result } from "better-result";
import { eq, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { EmptyFilter } from "drizzle-orm/relations";

import {
  documentReferenceBase,
  RESOURCE_TYPE,
  resourceRef,
  resourceUpdatedRealtimeEvent,
} from "@stll/api-contract";
import { compareCodeUnit } from "@stll/collation";

import { rootDb } from "@/api/db/root";
import type { Transaction } from "@/api/db/root";
import {
  documentCitations,
  type DocumentCitationStatus,
  entities,
  extractedContent,
  type LinkMetadata,
  type searchDocuments,
} from "@/api/db/schema";
import type { FieldContent } from "@/api/db/schema-validators";
import { setSharedLockTimeout } from "@/api/db/shared-pool-timeouts";
import { captureError } from "@/api/lib/analytics/capture";
import { arrayOrEmpty } from "@/api/lib/array";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  withAggregateLock,
  withAggregateTransaction,
} from "@/api/lib/db/aggregate-lock";
import { lockForWrite } from "@/api/lib/db/lock-for-write";
import { timestampCasToken } from "@/api/lib/db/timestamp-cas";
import type { TimestampCasToken } from "@/api/lib/db/timestamp-cas";
import { DOCUMENT_CITATION_GRAMMAR_VERSION } from "@/api/lib/document-citations/extract";
import {
  type PreparedDocumentCitationRow,
  prepareDocumentCitations,
} from "@/api/lib/document-citations/project";
import { CITATION_BATCH_SIZE } from "@/api/lib/document-citations/resolve";
import {
  loadCurrentExtractedContentsForSearchIndex,
  unreadCitationsAssignments,
} from "@/api/lib/document-content-provenance";
import { docxReviewMarkupToSearchText } from "@/api/lib/docx-review-markup";
import { recordText } from "@/api/lib/fields/record-text";
import { LIMITS } from "@/api/lib/limits";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { createCursorPage, iterateCursorPages } from "@/api/lib/pagination";
import { isoToRegconfig } from "@/api/lib/search/detect-language";
import { syncWorkspaceSearchActivity } from "@/api/lib/search/index-global";
import {
  buildSearchPreviewPassages,
  buildSearchPreviewPassageSelect,
} from "@/api/lib/search/preview-passages";
import { lockCurrentSearchProjectionRepair } from "@/api/lib/search/projection-repair-fence";
import type { SearchProjectionRepairFence } from "@/api/lib/search/projection-repair-fence";
import { fileNameSearchText } from "@/api/lib/search/query";
import { broadcast } from "@/api/lib/sse";

type SearchDocumentRow = typeof searchDocuments.$inferInsert;
type ExtractedContentSource = Pick<
  typeof extractedContent.$inferSelect,
  "sourceEntityVersionId" | "sourceFieldId" | "sourceFileId" | "sourceSha256Hex"
> & {
  /**
   * `extracted_at` rendered by Postgres, never a JS `Date`. The column
   * defaults to `now()`, so a `Date` round-trip drops its microseconds and
   * the upsert's provenance fence would then never match — making every
   * re-index of the entity a silent no-op. `null` when the row was created
   * after the token was read, which fails the fence closed.
   */
  extractedAtToken: TimestampCasToken | null;
};

/** How the citations of a document were stored, and from what. */
type StoredCitations = Pick<
  typeof extractedContent.$inferSelect,
  "citationsBasis" | "citationsOutcome"
>;

type BuiltSearchDocument = Omit<
  SearchDocumentRow,
  "searchableText" | "title"
> & {
  extractedContentSource: ExtractedContentSource | null;
  searchableText: string;
  citationText: string;
  /** The countries whose law the document's organization practises. */
  jurisdictions: readonly string[];
  storedCitations: StoredCitations | null;
  paged: boolean;
  semanticUpdatedAtToken: TimestampCasToken;
  versionSetToken: string;
  sourceVersionId: SafeId<"entityVersion">;
  title: string;
};

type IndexedSearchDocument = {
  entityId: SafeId<"entity">;
};

// Compare the complete projection inputs, including tombstones. Entity
// timestamps do not change when a non-current version is deleted.
const versionSetToken = (entityId: SQL, workspaceId: SQL) => sql<string>`(
  SELECT COALESCE(jsonb_agg(
    jsonb_build_array(v.id, v.stamp, v.deleted_at IS NOT NULL)
    ORDER BY v.version_number DESC, v.id DESC
  ), '[]'::jsonb)::text
  FROM (
    SELECT id, stamp, deleted_at, version_number
    FROM entity_versions
    WHERE entity_id = ${entityId} AND workspace_id = ${workspaceId}
    ORDER BY version_number DESC, id DESC
  ) v
)`;

const linkMetadataSearchText = (metadata: LinkMetadata | null): string => {
  if (!metadata) {
    return "";
  }
  return [
    metadata.url,
    metadata.snippet,
    metadata.citation,
    metadata.jurisdiction,
    metadata.sourceType,
  ]
    .filter((part): part is string => Boolean(part?.trim()))
    .join(" ");
};

const extractFieldText = (content: FieldContent): string => {
  switch (content.type) {
    case "text":
      return content.value;
    case "single-select":
      return content.value ?? "";
    case "multi-select":
      return content.value.join(" ");
    case "date":
      return content.value ?? "";
    case "int":
      return String(content.value);
    case "money":
      // The amount is searchable in minor units; the currency code is what a
      // reader is likely to type ("EUR").
      return `${content.amountCents} ${content.currency}`;
    case "person":
      return content.name;
    case "record":
      return recordText(content.state);
    case "file":
      return content.fileName ? fileNameSearchText(content.fileName) : "";
    case "error":
    case "pending":
    case "unsupported":
    case "clip":
      return "";
    default: {
      content satisfies never;
      return panic(`Unhandled content: ${String(content)}`);
    }
  }
};

const buildSearchDocument = async (
  entityId: SafeId<"entity">,
  database: Pick<typeof rootDb, "query" | "select">,
): Promise<BuiltSearchDocument | null> => {
  // The CAS tokens must be rendered to text by Postgres: a JS Date round-trip
  // truncates microseconds and the upsert's compare-at-full-precision guard
  // would then never match. Reading the tokens in a separate query is safe:
  // the upsert re-checks version and tokens under FOR UPDATE, so a concurrent
  // update makes the CAS miss and the follow-up index event re-runs the build.
  // All tokens are read BEFORE the projection they fence, so extraction
  // landing in between can only make the fence miss, never let stale text
  // through. `extracted_content.entity_id` is the primary key, so the
  // correlated read is scalar by construction.
  const [tokenRow] = await database
    .select({
      versionSetToken: versionSetToken(
        sql`${entities.id}`,
        sql`${entities.workspaceId}`,
      ),
      semanticUpdatedAtToken: sql<TimestampCasToken>`
        COALESCE(${entities.updatedAt}, ${entities.createdAt})::text
      `,
      extractedAtToken: sql<TimestampCasToken | null>`(
        SELECT ${timestampCasToken(extractedContent.extractedAt)}
        FROM extracted_content
        WHERE ${extractedContent.entityId} = ${entities.id}
      )`,
    })
    .from(entities)
    .where(eq(entities.id, entityId))
    .limit(1);
  if (!tokenRow) {
    return null;
  }

  const entity = await database.query.entities.findFirst({
    where: { id: { eq: entityId } },
    columns: {
      id: true,
      workspaceId: true,
      kind: true,
      name: true,
      metadata: true,
      createdAt: true,
      updatedAt: true,
    },
    with: {
      workspace: {
        columns: { organizationId: true },
      },
      currentVersion: {
        columns: { createdAt: true, id: true },
        with: {
          fields: {
            columns: { content: true, id: true, propertyId: true },
          },
        },
      },
      extractedContent: {
        columns: {
          citationsBasis: true,
          citationsOutcome: true,
          extractedAt: true,
          ocrRunId: true,
          language: true,
          sourceEntityVersionId: true,
          sourceFieldId: true,
          sourceFileId: true,
          sourceSha256Hex: true,
        },
      },
    },
  });

  if (!entity) {
    return null;
  }

  const workspace = entity.workspace ?? panic("Entity has no workspace");
  const version =
    entity.currentVersion ?? panic("Entity has no currentVersion");
  // Page through every version: truncation would hide old printed references.
  const versionPages = iterateCursorPages(async (cursor) => {
    const rows = await database.query.entityVersions.findMany({
      where: {
        entityId: { eq: entityId },
        workspaceId: { eq: entity.workspaceId },
        versionNumber: cursor === null ? EmptyFilter : { lt: Number(cursor) },
      },
      // Include tombstones: a deleted newer version must prevent legacy text
      // from being attributed to a promoted older version.
      columns: { deletedAt: true, id: true, stamp: true, versionNumber: true },
      orderBy: { versionNumber: "desc" },
      limit: LIMITS.versionsPageSizeDefault + 1,
    });
    return createCursorPage({
      rows,
      limit: LIMITS.versionsPageSizeDefault,
      cursorForItem: (row) => String(row.versionNumber),
    });
  });

  const fieldTexts: string[] = [];
  let title = entity.name;

  // Sort by propertyId (an internal id) for deterministic title extraction
  const sortedFields = [...version.fields].toSorted((a, b) =>
    compareCodeUnit(a.propertyId, b.propertyId),
  );

  for (const field of sortedFields) {
    const text = extractFieldText(field.content);
    if (text) {
      // Task names come from the task itself. Their fields remain searchable.
      const content = field.content;
      if (
        entity.kind !== "task" &&
        !title &&
        (content.type === "file" || content.type === "text")
      ) {
        title = content.type === "file" ? content.fileName : text.slice(0, 256);
      }
      fieldTexts.push(text);
    }
  }

  // Link entities carry their meaningful searchable bits (URL,
  // citation, jurisdiction, snippet, source type) in metadata.
  const linkText = linkMetadataSearchText(entity.metadata);
  if (linkText) {
    fieldTexts.push(linkText);
  }

  // Every reference the document still carries, not only the current one: a
  // move between matters or a matter re-reference leaves older versions
  // stamped with what was printed on them, and a reader searching that
  // reference has to find the document it names. Tombstoned versions are
  // excluded, so a deleted version's reference stops resolving here the same
  // way it stops resolving everywhere else.
  const stampTexts = new Set<string>();
  for await (const versions of versionPages) {
    for (const { deletedAt, stamp } of versions) {
      if (deletedAt || !stamp) {
        continue;
      }
      // PostgreSQL parses a whole stamp as one token, so index its base too.
      stampTexts.add(stamp);
      stampTexts.add(documentReferenceBase(stamp));
    }
  }
  if (stampTexts.size > 0) {
    fieldTexts.push([...stampTexts].join(" "));
  }

  // Append decrypted file content when available.
  // Store the PG regconfig name (not ISO code) so the
  // FTS provider can use it directly.
  let language: string | null = null;
  let citationText = "";

  const extractedContentRow = entity.extractedContent;
  // Search indexing is an organization-wide system projection.
  try {
    const currentExtractedContent = (
      await loadCurrentExtractedContentsForSearchIndex(
        database,
        "search-indexing",
        {
          entityIds: [entityId],
          organizationId: workspace.organizationId,
        },
      )
    ).at(0);
    if (currentExtractedContent) {
      language = isoToRegconfig(currentExtractedContent.language);
      const plaintext = currentExtractedContent.text;
      if (plaintext) {
        citationText = replaceNulBytesWithSpace(plaintext);
        fieldTexts.push(docxReviewMarkupToSearchText(plaintext));
      }
    }
  } catch (error) {
    // Decryption fails when CONTENT_ENCRYPTION_KEY was
    // added or rotated after this content was stored.
    // Keep the last complete projection until re-extraction fixes it.
    captureError(
      error,
      handlerErrorContext("search.buildSearchDocument", { entityId }),
    );
    throw error;
  }

  const settings =
    citationText === ""
      ? undefined
      : await database.query.organizationSettings.findFirst({
          where: { organizationId: { eq: workspace.organizationId } },
          columns: { practiceJurisdictions: true },
        });

  return {
    entityId: entity.id,
    extractedContentSource: extractedContentRow
      ? {
          extractedAtToken: tokenRow.extractedAtToken,
          sourceEntityVersionId: extractedContentRow.sourceEntityVersionId,
          sourceFieldId: extractedContentRow.sourceFieldId,
          sourceFileId: extractedContentRow.sourceFileId,
          sourceSha256Hex: extractedContentRow.sourceSha256Hex,
        }
      : null,
    organizationId: workspace.organizationId,
    workspaceId: entity.workspaceId,
    kind: entity.kind,
    title,
    searchableText: fieldTexts.join(" "),
    citationText,
    jurisdictions: arrayOrEmpty(settings?.practiceJurisdictions).map(
      ({ countryCode }) => countryCode,
    ),
    storedCitations: extractedContentRow,
    // Recognised text always separates its pages. Text read from a file does
    // so only for some files, and none did before pages were kept, so there
    // the separators themselves are the evidence, never the file type.
    paged: Boolean(extractedContentRow?.ocrRunId),
    language,
    sourceVersionId: version.id,
    semanticUpdatedAtToken: tokenRow.semanticUpdatedAtToken,
    versionSetToken: tokenRow.versionSetToken,
    updatedAt: entity.updatedAt ?? entity.createdAt,
  };
};

/**
 * Build a search document and upsert it into `search_documents`,
 * computing the `tsv` column with the per-document regconfig.
 */
// Postgres `text` and `tsvector` reject NUL (`\u0000`). Extracted document
// text reaches this boundary through encrypted `bytea`, which preserves NULs
// from binary-ish sources, so the projection write is the one place every
// producer funnels through — strip here, not at each producer.
const stripNulBytes = (text: string): string => text.replaceAll("\u0000", "");

/**
 * Preserve UTF-16 character offsets against stored `extracted_content.text`
 * while keeping NUL bytes out of extracted `raw_text` stored in Postgres.
 */
export const replaceNulBytesWithSpace = (text: string): string =>
  text.replaceAll("\u0000", " ");

/**
 * Whether an index looks up citations itself. A request does not wait for
 * them: it leaves the lookup to the job of the repair queue.
 */
export type CitationLookup = "now" | "later";

/** What an index left to look up; `none` also when it published nothing. */
export type CitationsLeft = "none" | "failed" | "due";

type EntityProjectionPublication =
  | { type: "direct"; lookup: "now" }
  /**
   * Queues the document in the transaction that publishes it, when citations
   * are left to look up. A repair holds its mark already, and a new one would
   * start its schedule over.
   */
  | {
      type: "queueing";
      lookup: CitationLookup;
      queueUnfinished: (tx: Transaction) => Promise<void>;
    }
  | {
      type: "repair";
      lookup: CitationLookup;
      fence: SearchProjectionRepairFence<"entity">;
    };

const DIRECT_PUBLICATION: EntityProjectionPublication = {
  type: "direct",
  lookup: "now",
};

const defaultNotifyEntityIndexed = (
  workspaceId: SafeId<"workspace">,
  id: SafeId<"entity">,
): void => {
  broadcast(
    workspaceId,
    resourceUpdatedRealtimeEvent(
      resourceRef({ type: RESOURCE_TYPE.ENTITY, id }),
    ),
  );
};

const BASIS_SEPARATOR = "|";

/**
 * What the stored citations of a text depend on: the extraction that holds
 * the text, the grammars it is read with and the countries whose short forms
 * are read in it.
 */
const citationsBasis = (
  extractedAtToken: TimestampCasToken,
  jurisdictions: readonly string[],
): string =>
  [
    extractedAtToken,
    `grammar ${DOCUMENT_CITATION_GRAMMAR_VERSION}`,
    ...[...new Set(jurisdictions)].toSorted(compareCodeUnit),
  ].join(BASIS_SEPARATOR);

const isCitationsOutcomeSettled = (
  outcome: DocumentCitationStatus,
): boolean => {
  switch (outcome) {
    case "indexed":
    case "maximum_reached":
    case "none_found":
      return true;
    case "failed":
    case "not_indexed":
      return false;
    default:
      outcome satisfies never;
      return panic("Unknown citation outcome");
  }
};

type CitationPublication =
  /** What is stored was read from this text; it stays. */
  | { type: "keep" }
  /**
   * The text is published now, its citations by a later repair. An outcome
   * that was not read from this text does not answer for it meanwhile.
   */
  | { type: "due"; replacesOutcomeOf: StoredCitations | null }
  | {
      type: "replace";
      rows: PreparedDocumentCitationRow[];
      /** `null` for an entity that has no citations to tell about. */
      outcome: DocumentCitationStatus | null;
      /** `null` when no text was read, so a text that returns is. */
      basis: string | null;
    };

type PlanCitationsOptions = {
  doc: BuiltSearchDocument;
  lookup: CitationLookup;
  prepareCitations: typeof prepareDocumentCitations;
};

const planCitations = async ({
  doc,
  lookup,
  prepareCitations,
}: PlanCitationsOptions): Promise<CitationPublication> => {
  const extractedAtToken = doc.extractedContentSource?.extractedAtToken ?? null;
  if (doc.kind !== "document" || extractedAtToken === null) {
    return { type: "replace", rows: [], outcome: null, basis: null };
  }
  if (!doc.citationText) {
    return { type: "replace", rows: [], outcome: "none_found", basis: null };
  }
  const basis = citationsBasis(extractedAtToken, doc.jurisdictions);
  if (
    doc.storedCitations?.citationsBasis === basis &&
    isCitationsOutcomeSettled(doc.storedCitations.citationsOutcome)
  ) {
    return { type: "keep" };
  }
  if (lookup === "later") {
    const isOfThisText =
      doc.storedCitations?.citationsBasis?.split(BASIS_SEPARATOR).at(0) ===
      extractedAtToken;
    return {
      type: "due",
      replacesOutcomeOf: isOfThisText ? null : doc.storedCitations,
    };
  }
  const prepared = await Result.tryPromise(
    async () =>
      await prepareCitations(doc.jurisdictions, doc, extractedAtToken),
  );
  if (prepared.isOk()) {
    return {
      type: "replace",
      rows: prepared.value.rows,
      outcome: prepared.value.citationsStatus,
      basis,
    };
  }
  captureError(
    prepared.error,
    handlerErrorContext("search.prepareDocumentCitations", {
      entityId: doc.entityId,
    }),
  );
  return { type: "replace", rows: [], outcome: "failed", basis };
};

const citationsLeft = (citations: CitationPublication): CitationsLeft => {
  switch (citations.type) {
    case "keep":
      return "none";
    case "due":
      return "due";
    case "replace":
      return citations.outcome === "failed" ? "failed" : "none";
    default:
      citations satisfies never;
      return panic("Unknown citation publication");
  }
};

/**
 * Clears the rows the document no longer has. Rows of an earlier extraction
 * are served to nobody and go even when new ones are still to come.
 */
const clearCitations = (
  { workspaceId, entityId, extractedContentSource }: BuiltSearchDocument,
  citations: CitationPublication,
): SQL => {
  const kept =
    citations.type === "replace"
      ? sql``
      : sql`AND extracted_at IS DISTINCT FROM ${extractedContentSource?.extractedAtToken ?? null}::timestamptz`;
  return sql`
    DELETE FROM document_citations
    WHERE workspace_id = ${workspaceId} AND entity_id = ${entityId} ${kept}
  `;
};

/** Stores how the citations stand now, unless that did not change. */
const citationsOutcomeUpdate = (
  { workspaceId, entityId, organizationId }: BuiltSearchDocument,
  citations: CitationPublication,
): SQL | null => {
  const extraction = sql`
    entity_id = ${entityId}
    AND organization_id = ${organizationId}
    AND workspace_id = ${workspaceId}
  `;
  switch (citations.type) {
    case "keep":
      return null;
    case "due":
      // A lookup that finished meanwhile stored another basis, and stays.
      return citations.replacesOutcomeOf === null
        ? null
        : sql`
            UPDATE extracted_content SET ${unreadCitationsAssignments}
            WHERE ${extraction}
              AND citations_basis
                IS NOT DISTINCT FROM ${citations.replacesOutcomeOf.citationsBasis}
          `;
    case "replace":
      return citations.outcome === null
        ? null
        : sql`
            UPDATE extracted_content
            SET citations_outcome = ${citations.outcome},
                citations_basis = ${citations.basis}
            WHERE ${extraction}
          `;
    default:
      citations satisfies never;
      return panic("Unknown citation publication");
  }
};

/**
 * Publishes the search text of an entity and the citations of its document.
 * Citations that were stored from the same text are left as they are, so an
 * edit of a name or a field does not read the document again.
 */
export const upsertSearchDocument = async (
  entityId: SafeId<"entity">,
  {
    database = rootDb,
    syncActivity = syncWorkspaceSearchActivity,
    prepareCitations = prepareDocumentCitations,
    notifyEntityIndexed = defaultNotifyEntityIndexed,
    lockTimeoutMs,
  }: IndexEntityDependencies = {},
  publication: EntityProjectionPublication = DIRECT_PUBLICATION,
): Promise<CitationsLeft> => {
  const built = await buildSearchDocument(entityId, database);
  if (!built) {
    return "none";
  }
  const doc = {
    ...built,
    searchableText: stripNulBytes(built.searchableText),
    title: stripNulBytes(built.title),
  };

  const regconfig = doc.language ?? "simple";
  const previewGeneration = Bun.randomUUIDv7();
  const previewPassages = buildSearchPreviewPassages(
    doc.title,
    doc.searchableText,
  );
  const observedSource = doc.extractedContentSource;
  const hasObservedSource = observedSource !== null;
  const citations = await planCitations({
    doc,
    lookup: publication.lookup,
    prepareCitations,
  });
  const left = citationsLeft(citations);

  const committed = await withAggregateTransaction(database, async (tx) => {
    if (lockTimeoutMs !== undefined) {
      await setSharedLockTimeout(tx, lockTimeoutMs);
    }
    // audit: skip - derived search projection synchronized from authoritative entity state
    const parents = await lockForWrite(tx, {
      organizationIds: [doc.organizationId],
      workspaceIds: [doc.workspaceId],
    });
    if (
      !parents.organizationIds.has(doc.organizationId) ||
      !parents.workspaceIds.has(doc.workspaceId)
    ) {
      return false;
    }
    // Version writers serialize on this entity. Take the lock in a separate
    // statement so the following CAS sees commits made while we waited.
    const locked = await withAggregateLock({
      aggregate: "entity",
      id: { id: doc.entityId, workspaceId: doc.workspaceId },
      mode: "update",
      tx,
    });
    if (locked.status !== "locked") {
      return false;
    }
    if (
      publication.type === "repair" &&
      !(await lockCurrentSearchProjectionRepair(tx, publication.fence))
    ) {
      return false;
    }

    // sql-perf-allow: bounded by one entities primary-key row and one extracted_content primary-key probe
    const indexed = await tx.execute<IndexedSearchDocument>(sql`
      WITH payload(title, searchable_text) AS (
        VALUES (${doc.title}::text, ${doc.searchableText}::text)
      )
      INSERT INTO search_documents (
        entity_id, organization_id, workspace_id,
        kind, title, searchable_text, language,
        updated_at, tsv
      )
      SELECT
        ${doc.entityId},
        ${doc.organizationId},
        ${doc.workspaceId},
        ${doc.kind},
        p.title,
        p.searchable_text,
        ${doc.language},
        ${doc.semanticUpdatedAtToken}::timestamptz,
        to_tsvector(
          ${regconfig}::regconfig,
          unaccent(arabic_normalize(
            coalesce(p.title, '') || ' ' ||
            coalesce(p.searchable_text, '')
          ))
        )
      FROM entities e
      INNER JOIN workspaces w ON w.id = e.workspace_id
      CROSS JOIN payload p
      WHERE e.id = ${doc.entityId}
        AND w.organization_id = ${doc.organizationId}
        AND e.workspace_id = ${doc.workspaceId}
        AND e.current_version_id = ${doc.sourceVersionId}
        AND ${versionSetToken(sql`e.id`, sql`e.workspace_id`)} = ${doc.versionSetToken}
        AND COALESCE(e.updated_at, e.created_at)
          IS NOT DISTINCT FROM ${doc.semanticUpdatedAtToken}::timestamptz
        AND (
          (
            ${hasObservedSource} = false
            AND NOT EXISTS (
              SELECT 1
              FROM extracted_content ec
              WHERE ec.entity_id = e.id
                AND ec.organization_id = ${doc.organizationId}
                AND ec.workspace_id = ${doc.workspaceId}
            )
          )
          OR
          (
            ${hasObservedSource} = true
            AND EXISTS (
              SELECT 1
              FROM extracted_content ec
              WHERE ec.entity_id = e.id
                AND ec.organization_id = ${doc.organizationId}
                AND ec.workspace_id = ${doc.workspaceId}
                AND ec.source_entity_version_id
                  IS NOT DISTINCT FROM ${observedSource?.sourceEntityVersionId ?? null}
                AND ec.source_field_id
                  IS NOT DISTINCT FROM ${observedSource?.sourceFieldId ?? null}
                AND ec.source_file_id
                  IS NOT DISTINCT FROM ${observedSource?.sourceFileId ?? null}
                AND ec.source_sha256_hex
                  IS NOT DISTINCT FROM ${observedSource?.sourceSha256Hex ?? null}
                AND ec.extracted_at
                  IS NOT DISTINCT FROM ${observedSource?.extractedAtToken ?? null}::timestamptz
            )
          )
        )
      ON CONFLICT (entity_id) DO UPDATE SET
        organization_id = EXCLUDED.organization_id,
        workspace_id = EXCLUDED.workspace_id,
        kind = EXCLUDED.kind,
        title = EXCLUDED.title,
        searchable_text = EXCLUDED.searchable_text,
        language = EXCLUDED.language,
        updated_at = EXCLUDED.updated_at,
        tsv = EXCLUDED.tsv
      RETURNING entity_id AS "entityId"
    `);

    if (!indexed.at(0)) {
      return false;
    }
    await tx.execute(sql`
      WITH cleared_citations AS (${clearCitations(doc, citations)})
      DELETE FROM search_document_preview_passages
      WHERE entity_id = ${doc.entityId}
    `);
    await tx.execute(sql`
      INSERT INTO search_document_preview_passages (
        entity_id, organization_id, workspace_id,
        generation, ordinal, content, tsv
      ) ${buildSearchPreviewPassageSelect({
        generation: previewGeneration,
        leadingValues: [
          sql`${doc.entityId}`,
          sql`${doc.organizationId}`,
          sql`${doc.workspaceId}`,
        ],
        passages: previewPassages,
        regconfig: sql`${regconfig}`,
        useUnaccent: true,
      })}
    `);
    await tx.execute(sql`
      UPDATE search_documents
      SET preview_generation = ${previewGeneration}::uuid
      WHERE entity_id = ${doc.entityId}
    `);
    if (citations.type === "replace") {
      const { rows } = citations;
      for (let i = 0; i < rows.length; i += CITATION_BATCH_SIZE) {
        await tx
          .insert(documentCitations)
          .values(rows.slice(i, i + CITATION_BATCH_SIZE));
      }
    }
    const outcomeUpdate = citationsOutcomeUpdate(doc, citations);
    if (outcomeUpdate !== null) {
      await tx.execute(outcomeUpdate);
    }
    if (left !== "none" && publication.type === "queueing") {
      await publication.queueUnfinished(tx);
    }
    await syncActivity(doc.workspaceId, tx);
    return true;
  });

  if (!committed) {
    return "none";
  }
  if (citations.type === "replace" && citations.outcome !== null) {
    notifyEntityIndexed(doc.workspaceId, doc.entityId);
  }
  return left;
};

/** Publishes under a queued mark; answers as `upsertSearchDocument` does. */
export const repairSearchDocument = async (
  fence: SearchProjectionRepairFence<"entity">,
  lookup: CitationLookup,
  dependencies: IndexEntityDependencies = {},
): Promise<CitationsLeft> =>
  await upsertSearchDocument(toSafeId<"entity">(fence.sourceId), dependencies, {
    fence,
    lookup,
    type: "repair",
  });

export type IndexEntityDependencies = {
  database?: Pick<typeof rootDb, "query" | "select" | "transaction">;
  syncActivity?: typeof syncWorkspaceSearchActivity;
  prepareCitations?: typeof prepareDocumentCitations;
  notifyEntityIndexed?: (
    workspaceId: SafeId<"workspace">,
    entityId: SafeId<"entity">,
  ) => void;
  /** How long the write waits for each lock; the pool's own limit if omitted. */
  lockTimeoutMs?: number;
};
