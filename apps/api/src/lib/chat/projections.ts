import * as v from "valibot";

import {
  CASE_LAW_CITATION_SUMMARY_SCAN_LIMIT,
  ENTITY_KINDS,
  NUMBER_SERIES_DOCUMENT_TYPES,
  TIME_ENTRY_ACTIVITY_GROUPS,
} from "@stll/api-contract";
import { RATE_TABLE_SCOPES } from "@stll/api-contract/billing";
import { moneySchema } from "@stll/api-contract/billing-money";
import { COURT_SENTENCE_KINDS } from "@stll/api-contract/case-law-court-sentences";
import { COURT_TIER_LABELS } from "@stll/api-contract/case-law-court-tiers";
import type { DoctrineTreatment } from "@stll/api-contract/case-law-doctrine";
import { extractionWarningsSchema } from "@stll/api-contract/case-law-extraction-warnings";
import {
  PUBLISHER_METADATA_CONFLICT_LIMIT,
  publisherMetadataConflictSchema,
} from "@stll/api-contract/case-law-publisher-metadata-conflicts";
import {
  DECISION_BODY_UNAVAILABLE_REASON,
  DECISION_TEXT_FIELD,
  DECISION_TEXT_SOURCE,
  DECISION_TEXT_WITHHELD_REASON,
  type DecisionTextFieldKey,
} from "@stll/api-contract/case-law-text-field";
import { CITATION_TRACKINGS } from "@stll/api-contract/citation-tracking";
import {
  READER_ANNOTATION_COLORS,
  READER_ANNOTATION_KINDS,
  READER_ANNOTATION_STYLES,
  READER_ANNOTATION_VISIBILITIES,
} from "@stll/api-contract/legal-reader-annotations";
import {
  wordingCheckSchema,
  wordingDateSchema,
} from "@stll/api-contract/legal-resolve";
import { LEGISLATION_DOCUMENT_STATUSES } from "@stll/api-contract/legislation-status";
import { MCP_CAPABILITY_EXECUTORS } from "@stll/api-contract/mcp-capability-executors";
import { exclusiveEndSchema } from "@stll/api-contract/provision-wording-on-day";
import { publicCountryUnavailableSchema } from "@stll/api-contract/public-country-capability";
import { LEGISLATION_SEARCH_MATCH_TYPES } from "@stll/api-contract/search";
import {
  CZ_INSOLVENCY_MATCH_BASES,
  CZ_INSOLVENCY_PHASES,
  CZ_VAT_FINDING_TYPES,
  CZ_VAT_SUBJECT_TYPES,
  ENTITY_CHECK_KINDS,
  ENTITY_CHECK_NOT_COVERED_REASONS,
  ENTITY_CHECK_SUBJECT_TYPES,
  ENTITY_CHECK_UNAVAILABLE_REASONS,
  PL_VAT_STATUSES,
} from "@stll/business-registries/entity-checks";
import { TEMPLATE_WARNING_CODES } from "@stll/docx-engine/template-warnings";
import { DECISION_PARAGRAPH_NUMBERING } from "@stll/legal-ast/court-paragraph-number";
import {
  DECISION_IDENTIFIER_TYPES,
  decisionIdentifierOmissionCountsSchema,
} from "@stll/legal-ast/decision-identifier";
import { READER_TEXT_QUOTE_ORPHAN_REASONS } from "@stll/legal-ast/reader-text-quote";

import { TIME_ENTRY_VISIBILITY } from "@/api/lib/billing-constants";
import {
  SANCTIONS_COMPANY_ID_COUNTRIES,
  SANCTIONS_COMPANY_REGISTRIES,
} from "@/api/lib/business-registries/sanctions-check-vocabulary";
import { SK_TAX_CHECK_KINDS } from "@/api/lib/business-registries/sk-tax-check";
import type { CITATION_TREATMENTS } from "@/api/lib/case-law/citation-vocabulary";
import {
  CENSUS_VERDICTS,
  createPublisherCensusSchema,
} from "@/api/lib/case-law/completeness-census-contract";
import { CASE_LAW_COVERAGE_FRESHNESS } from "@/api/lib/case-law/coverage-freshness";
import {
  CASE_LAW_COMPLETENESS_REASON,
  CASE_LAW_COUNTRY_HEALTHS,
  createCaseLawSourceHealthSchema,
} from "@/api/lib/case-law/coverage-verdict-contract";
import {
  DECISION_READ_ABSENCE_STATUSES,
  DECISION_READ_STATUS,
} from "@/api/lib/case-law/decision-read-vocabulary";
import {
  MAX_QUOTATIONS,
  provisionQuotationsSchema,
  quotationSchema,
} from "@/api/lib/case-law/provision-quotations";
import {
  createPublicationProofFields,
  PUBLICATION_YEAR_DESCRIPTION,
  publicationCoverageBasisField,
} from "@/api/lib/case-law/publication-coverage-contract";
import { DECISION_QUERY_WARNING_CODES } from "@/api/lib/case-law/search-warnings";
import { MANAGED_AI_RESIDENCIES } from "@/api/lib/chat/ai-data-policy";
import {
  DOCUMENT_PROCESSING_FAILURE_CODE,
  DOCUMENT_PROCESSING_KIND,
  DOCUMENT_PROCESSING_REQUIRED_STATUS,
} from "@/api/lib/document-processing-contract";
import { fileDeliverySchema } from "@/api/lib/file-delivery/delivery";
import { fileDeliveryOutputAliases } from "@/api/lib/file-delivery/output-aliases";
import { fileDeliveryTextSchema } from "@/api/lib/file-delivery/text";
import { legislationAmendmentEffectSchema } from "@/api/lib/legal-search/legislation-amendment-effect";
import { LEGISLATION_AMENDMENT_CHANGE_KINDS } from "@/api/lib/legal-search/legislation-ingestion-types";
import type { LegislationAmendmentCoverage } from "@/api/lib/legal-search/legislation-ingestion-types";
import {
  SANCTIONS_CLASSIFICATIONS,
  SANCTIONS_ENTITY_TYPES,
  SANCTIONS_FIELD_COMPARISONS,
  SANCTIONS_IDENTITY_FIELDS,
  SANCTIONS_PENDING_UPDATE_CODES,
  SANCTIONS_SCREENING_STATUSES,
  SANCTIONS_SOURCE_IDS,
  SANCTIONS_UNAVAILABLE_REASONS,
} from "@/api/lib/lists/sanctions/screening-vocabulary";
import { SEARCH_PAGINATION_OUTCOME_PROJECTION_SCHEMA } from "@/api/lib/search/pagination-outcome-projection";
import {
  REFORMAT_NOTE_ITEM_KINDS,
  REFORMAT_NUMBERING_MODES,
  REFORMAT_PARAGRAPH_ROLES,
  REFORMAT_TEMPLATE_HEALTH_KINDS,
} from "@/api/lib/templates/reformat-into-template-contract";

import {
  caseNumberTypeProjection,
  searchTotalProjection,
} from "./case-law-result-projections";
import { decisionBodySourceProjection } from "./decision-body-source-projection";
import { DECISION_REVIEWS_PROJECTION } from "./decision-review-projection";
import {
  statuteExpressionLabel,
  statuteTextGapsProjection,
} from "./legislation-result-projections";
import {
  chatEntityRef,
  chatRef,
  contentText,
  passthroughId,
  projectionBranch,
  publicUrl,
  strippedField,
  strippedObject,
  unenumeratedJson,
} from "./projection-schema";

export {
  READ_STATUTE_PROVISIONS_PROJECTION,
  READ_PROVISION_HISTORY_PROJECTION,
} from "./legislation-result-projections";

export { SEARCH_CASE_LAW_PROJECTION } from "./case-law-result-projections";

/**
 * Per-tool chat projection schemas, one artifact per projected registry tool.
 * Split out of `ref-field-map.ts` so the MCP handler modules can import their
 * own projection (to `satisfies`-tie their payload literals against
 * `v.InferInput`) without a cycle: `ref-field-map.ts` derives its key unions
 * from `static-tool-definitions`, which imports every `mcp/*-tools.ts` module,
 * so a handler importing the map would close a loop. This module must import
 * nothing from `@/api/mcp/*` or other handler slices — only the annotation
 * vocabulary from `./projection-schema`.
 *
 * Lives in `lib/` rather than the chat handler slice for the same reason the
 * importers are handlers: handlers -> lib is the only correct direction. Were
 * these schemas to stay under `handlers/chat/`, every MCP tool module and the
 * shared MCP core would depend on the chat slice, and `lib-to-handler-imports`
 * is a ratcheted metric.
 *
 * The constants deliberately carry their precise inferred builder types (no
 * `ChatProjectionSchema` widening): the handlers' compile-time ties need
 * `v.InferInput` over the real entries. `ref-field-map.ts` still widens at its
 * `RefMediationEntry.projection` boundary, so the map's surface is unchanged.
 */

// --- Chat projection schemas -------------------------------------------------
// One artifact per projected tool: the exact shape the chat surface forwards,
// with per-field chat semantics attached (`chatRef`/`chatEntityRef`/
// `passthroughId`/`strippedField`). `projectForChat` strict-parses each
// payload against its schema (an undeclared handler field fails closed BEFORE
// it can reach the model) and applies the annotations in the same walk, so
// shape and ref decisions cannot drift. Every schema is written from the
// handler's own payload construction (`apps/api/src/mcp/*-tools.ts`), branch
// by branch; per-tool derivation tests in `projection-schema.test.ts` pin
// each schema's derived lists to the hand lists they replaced.

/**
 * What `detail: "full"` adds to the one matter a list_matters page names:
 * its client, counts, recent entities, linked contacts and members. Source of
 * truth: `readMatterDetail` (`stella-tools.ts`) composing
 * `readWorkspaceHandler`, `readOverviewHandler` (avatar URLs stripped at the
 * handler), and the contact/member card mappers.
 */
const LIST_MATTERS_DETAIL_PROJECTION = v.strictObject({
  clientName: v.nullable(v.string()),
  contactsOverflow: v.boolean(),
  overview: v.strictObject({
    entityCount: v.number(),
    documentCount: v.number(),
    taskCount: v.number(),
    recentEntities: v.array(
      v.strictObject({
        // The overview handler's `entityId`, named as inputs take it. Every
        // recent entity belongs to the one matter a full read serves, so
        // its workspace is that record's `id`.
        documentId: chatEntityRef({ from: "outputPath", path: "matters.0.id" }),
        // The entity's own name (often a file name): content, not a handle.
        name: contentText(),
        kind: v.string(),
        status: v.nullable(v.string()),
        priority: v.nullable(v.string()),
        listItemType: v.nullable(v.string()),
        dueDate: v.nullable(v.string()),
        mimeType: v.nullable(v.string()),
        // The primary-field plumbing ids exist for the web UI (mime icon,
        // click-to-open); chat cannot act on them and they carry raw UUIDs
        // whenever a recent entity has a primary field, which tripped the
        // UUID backstop on every non-empty matter until they were stripped.
        fieldId: strippedField(),
        propertyId: strippedField(),
        pdfFileId: strippedField(),
        encrypted: v.boolean(),
        createdAt: v.string(),
        updatedAt: v.nullable(v.string()),
        createdBy: v.nullable(v.string()),
        createdByDeletedAt: v.nullable(v.string()),
        assignedTo: v.nullable(v.string()),
        assignedToDeletedAt: v.nullable(v.string()),
      }),
    ),
  }),
  contacts: v.array(
    v.strictObject({
      // The matter-contact link id, so link_matter_contact can unlink a
      // precise role even when the contact holds several: a handle, no chat
      // ref kind.
      matterContactId: passthroughId(),
      contactId: chatRef("contact"),
      displayName: v.string(),
      role: v.string(),
      type: v.string(),
    }),
  ),
  members: v.array(
    v.strictObject({
      // Workspace member (user) id: a handle save_task assignees accept.
      userId: passthroughId(),
      name: v.string(),
    }),
  ),
});

/**
 * list_matters. Source of truth: `handleListMattersTool` (`stella-tools.ts`):
 * one row per matter plus the opaque page cursor; a full read is a page of
 * the one matter, carrying `detail`.
 */
export const LIST_MATTERS_PROJECTION = v.strictObject({
  matters: v.array(
    v.strictObject({
      // A matter's id IS its workspace id: a matter chat ref.
      id: chatRef("matter"),
      name: v.string(),
      reference: v.string(),
      status: v.string(),
      lastActivityAt: v.string(),
      createdAt: v.string(),
      detail: v.optional(LIST_MATTERS_DETAIL_PROJECTION),
    }),
  ),
  // Opaque base64 cursor (boundary matter id), not UUID-formatted.
  nextCursor: v.nullable(passthroughId()),
  // Only on an empty page while the organization has no practice
  // jurisdictions: how to set them.
  nextStep: v.optional(v.string()),
});

/**
 * One directory email/phone as persisted in the contacts jsonb columns
 * (`contactEmailSchema`/`contactPhoneSchema`, `db/schema-validators.ts`):
 * a closed-set `type`, the address/number, an `isPrimary` flag, and an
 * optional free-text label.
 */
const contactEmailProjection = v.strictObject({
  type: v.string(),
  address: v.string(),
  isPrimary: v.boolean(),
  label: v.optional(v.string()),
});

const contactPhoneProjection = v.strictObject({
  type: v.string(),
  number: v.string(),
  isPrimary: v.boolean(),
  label: v.optional(v.string()),
});

/**
 * list_contacts. Source of truth: `listContactsPage`
 * (`handlers/contacts/list-query.ts`), whose `Page` envelope
 * (`items`/`limit`/`nextCursor`) is projected by `handleListContactsTool`.
 * The handler converts database timestamps to ISO strings at that boundary.
 * The jsonb directory columns
 * (`emails`/`phones`/`tags`) are nullable at the column level.
 */
export const LIST_CONTACTS_PROJECTION = v.strictObject({
  items: v.array(
    v.strictObject({
      id: chatRef("contact"),
      type: v.string(),
      displayName: v.string(),
      firstName: v.nullable(v.string()),
      lastName: v.nullable(v.string()),
      organizationName: v.nullable(v.string()),
      emails: v.nullable(v.array(contactEmailProjection)),
      phones: v.nullable(v.array(contactPhoneProjection)),
      tags: v.nullable(v.array(v.string())),
      color: v.nullable(v.string()),
      createdAt: v.string(),
      clientMatterCount: v.number(),
    }),
  ),
  limit: v.number(),
  // Opaque `[displayName, id]` cursor; embeds a contact id but is
  // base64url-encoded, not UUID-formatted.
  nextCursor: v.nullable(passthroughId()),
});

/**
 * search_across_matters. Source of truth: `handleSearchAcrossMattersTool`
 * (`stella-tools.ts`) mapping the search provider's hits. Hits span multiple
 * matters, so each entity recovers its workspace from the sibling
 * `matterId` field.
 */
export const SEARCH_ACROSS_MATTERS_PROJECTION = v.strictObject({
  totalCount: v.number(),
  // Opaque provider cursor, never UUID-formatted: plain data, not a handle.
  nextCursor: v.nullable(v.string()),
  hits: v.array(
    v.strictObject({
      documentId: chatEntityRef({ from: "sibling", key: "matterId" }),
      matterId: chatRef("matter"),
      workspaceName: v.string(),
      // The index title: the entity name, else its file name or the start
      // of its text, so it is document content like the headline.
      name: contentText(),
      kind: v.picklist(ENTITY_KINDS),
      headline: v.nullable(contentText()),
      /** Names the pages of the file no search finds; null when none. */
      missingText: v.nullable(v.string()),
    }),
  ),
});

/**
 * read_content_across_matters. Source of truth:
 * `handleReadContentAcrossMattersTool` (`stella-tools.ts`); `nextCursor` is
 * the numeric char-offset window cursor the egress pipeline writes back.
 */
export const READ_CONTENT_ACROSS_MATTERS_PROJECTION = v.strictObject({
  /** One-based positions in the envelope's attachment list. */
  attachments: v.optional(
    v.array(
      v.strictObject({
        position: v.number(),
        documentId: chatEntityRef({ from: "outputPath", path: "matterId" }),
      }),
    ),
  ),
  charCount: v.number(),
  // The output entity is the request's own `document_id` input, so hydration
  // reuses the dehydrated ref; the sibling source (the hand entry's
  // declaration, kept verbatim) only backs a non-echo payload.
  documentId: chatEntityRef({ from: "sibling", key: "matterId" }),
  kind: v.picklist(ENTITY_KINDS),
  /** Names the pages of the file `text` has nothing of; null when whole. */
  missingText: v.nullable(v.string()),
  name: contentText(),
  text: contentText(),
  truncated: v.boolean(),
  nextCursor: v.nullable(v.string()),
  matterId: chatRef("matter"),
});

/**
 * read_contact. Source of truth: `handleReadContactTool` (`stella-tools.ts`);
 * `emails`/`phones` pass through `arrayOrEmpty`, so they are always arrays.
 */
export const READ_CONTACT_PROJECTION = v.strictObject({
  contactId: chatRef("contact"),
  updatedAt: v.string(),
  /** Source system and id when the contact was imported; else null. */
  external: v.nullable(
    v.strictObject({ source: v.string(), id: passthroughId() }),
  ),
  type: v.string(),
  displayName: v.string(),
  firstName: v.nullable(v.string()),
  lastName: v.nullable(v.string()),
  organizationName: v.nullable(v.string()),
  emails: v.array(contactEmailProjection),
  phones: v.array(contactPhoneProjection),
  dateOfBirth: v.nullable(
    v.variant("precision", [
      projectionBranch(
        v.strictObject({ precision: v.literal("year"), year: v.number() }),
      ),
      projectionBranch(
        v.strictObject({
          precision: v.literal("month"),
          year: v.number(),
          month: v.number(),
        }),
      ),
      projectionBranch(
        v.strictObject({
          precision: v.literal("day"),
          year: v.number(),
          month: v.number(),
          day: v.number(),
        }),
      ),
    ]),
  ),
  nationalityCodes: v.array(v.string()),
});

/**
 * list_documents. Source of truth: `handleListDocumentsTool`
 * (`document-tools.ts`) — the selected entity columns minus the cursor
 * timestamp. `matter_id` is required input, so it is every row's workspace.
 */
export const LIST_DOCUMENTS_PROJECTION = v.strictObject({
  documents: v.array(
    v.strictObject({
      id: chatEntityRef({ from: "inputParam", param: "matter_id" }),
      name: contentText(),
      kind: v.string(),
      parentId: v.nullable(
        chatEntityRef({ from: "inputParam", param: "matter_id" }),
      ),
    }),
  ),
  // Opaque `[createdAt, id]` cursor; embeds an entity id, not UUID-formatted.
  nextCursor: v.nullable(passthroughId()),
});

/**
 * The `FieldContent` union (`schema-validators.ts`), modeled variant by
 * variant so a new file-plumbing field cannot slip past the strict parse. The
 * tool already leaves out a file's previews and conversion states
 * (`documentFieldContent`); the file ids and integrity hash it returns are
 * machinery chat cannot act on: stripped, which keeps the raw
 * `content.id`/`content.pdfFileId` file UUIDs (the second prod backstop trip)
 * out of the model context entirely.
 */
const documentFieldContentProjection = v.variant("type", [
  projectionBranch(
    v.strictObject({ version: v.literal(1), type: v.literal("error") }),
  ),
  projectionBranch(
    v.strictObject({ version: v.literal(1), type: v.literal("pending") }),
  ),
  projectionBranch(
    v.strictObject({ version: v.literal(1), type: v.literal("unsupported") }),
  ),
  projectionBranch(
    v.strictObject({
      version: v.literal(1),
      type: v.literal("file"),
      id: strippedField(),
      fileName: contentText(),
      mimeType: v.string(),
      sizeBytes: v.number(),
      encrypted: v.boolean(),
      sha256Hex: strippedField(),
      pdfFileId: strippedField(),
      scanWarnings: v.optional(v.array(v.string())),
    }),
  ),
  projectionBranch(
    v.strictObject({
      version: v.literal(1),
      type: v.literal("text"),
      value: v.string(),
    }),
  ),
  projectionBranch(
    v.strictObject({
      version: v.literal(1),
      type: v.literal("single-select"),
      value: v.nullable(v.string()),
    }),
  ),
  projectionBranch(
    v.strictObject({
      version: v.literal(1),
      type: v.literal("multi-select"),
      value: v.array(v.string()),
    }),
  ),
  projectionBranch(
    v.strictObject({
      version: v.literal(1),
      type: v.literal("date"),
      value: v.nullable(v.string()),
    }),
  ),
  projectionBranch(
    v.strictObject({
      version: v.literal(1),
      type: v.literal("int"),
      value: v.number(),
      currency: v.nullable(v.string()),
    }),
  ),
  projectionBranch(
    v.strictObject({
      version: v.literal(1),
      type: v.literal("money"),
      amountCents: v.number(),
      currency: v.string(),
    }),
  ),
  projectionBranch(
    v.strictObject({
      version: v.literal(1),
      type: v.literal("person"),
      // The workspace member handle is the person's reference: the model
      // links the name with it (`#stella-user=<userId>`, PEOPLE MENTIONS) the
      // way it links an entity with its `ent_N`. Null for a non-member.
      userId: v.nullable(passthroughId()),
      name: v.string(),
      image: strippedField(),
    }),
  ),
  projectionBranch(
    v.strictObject({
      version: v.literal(1),
      type: v.literal("clip"),
      url: v.string(),
      snippet: v.exactOptional(v.string()),
      citation: v.exactOptional(v.string()),
      jurisdiction: v.exactOptional(v.string()),
      sourceType: v.exactOptional(v.string()),
    }),
  ),
  projectionBranch(
    v.strictObject({
      version: v.literal(1),
      type: v.literal("record"),
      schemaVersion: v.number(),
      // Typed values (a register entry, a list of proceedings) and their
      // source provenance, shaped by the column's schema rather than paths
      // this projection could enumerate.
      state: unenumeratedJson(),
    }),
  ),
]);

/**
 * One field row of a document version, shared by read_document's default and
 * specific-version branches (both select `{ id, propertyId, content }`).
 */
const documentFieldProjection = v.strictObject({
  // Field-row handle, no chat ref kind.
  id: passthroughId(),
  propertyId: chatRef("property"),
  content: documentFieldContentProjection,
});

/** One version-history entry (`loadVersionHistory`, `document-tools.ts`). */
const documentVersionEntryProjection = v.strictObject({
  // Entity-version handle, no chat ref kind.
  id: passthroughId(),
  versionNumber: v.number(),
  stamp: v.nullable(v.string()),
  label: v.nullable(v.string()),
  description: v.nullable(v.string()),
  createdAt: v.string(),
});

// The output entity IS the request's own `document_id` input in every branch;
// hydration reuses the ref dehydrated on the way in.
const readDocumentEntityId = () =>
  chatEntityRef({ from: "inputEntity", param: "document_id" });

const documentProcessingRemediationProjection = v.variant("type", [
  projectionBranch(
    v.strictObject({
      type: v.literal("action"),
      tool: v.literal(MCP_CAPABILITY_EXECUTORS.write),
      // Internal chat cannot invoke generic capabilities. Strip arguments
      // defensively if this unreachable branch is ever returned.
      arguments: strippedObject({
        capability: v.literal("entities.ocr.create"),
        input: v.strictObject({
          params: v.strictObject({
            matterId: passthroughId(),
            entityId: passthroughId(),
          }),
          body: v.strictObject({ fieldId: passthroughId() }),
        }),
      }),
    }),
  ),
  projectionBranch(
    v.strictObject({
      type: v.literal("escalation"),
      requiredScope: v.literal("stella:matters_write"),
      requiredPermission: v.literal("entity:update"),
      instruction: v.string(),
    }),
  ),
]);

const documentContentStateProjection = v.variant("status", [
  projectionBranch(v.strictObject({ status: v.literal("not_applicable") })),
  projectionBranch(
    v.strictObject({
      status: v.literal("ready"),
      source: v.picklist(["direct_docx", "extracted_text"]),
      sourceVersionId: passthroughId(),
      updatedAt: v.string(),
      /** Pages recognition found no text on, such as "7, 9-11". */
      pagesWithoutText: v.optional(v.string()),
    }),
  ),
  projectionBranch(
    v.strictObject({
      status: v.literal("partial"),
      source: v.literal("extracted_text"),
      sourceVersionId: passthroughId(),
      updatedAt: v.string(),
      /** Pages the text lacks, such as "2, 5-9". */
      unreadPages: v.string(),
      recognition: v.variant("status", [
        projectionBranch(v.strictObject({ status: v.literal("pending") })),
        projectionBranch(
          v.strictObject({
            status: v.literal("failed"),
            retryable: v.boolean(),
            remediation: documentProcessingRemediationProjection,
          }),
        ),
        projectionBranch(
          v.strictObject({
            status: v.literal("not_started"),
            remediation: documentProcessingRemediationProjection,
          }),
        ),
      ]),
    }),
  ),
  projectionBranch(
    v.strictObject({
      status: v.literal("pending"),
      processingKind: v.literal(DOCUMENT_PROCESSING_KIND),
      runId: v.nullable(passthroughId()),
      sourceVersionId: passthroughId(),
    }),
  ),
  projectionBranch(
    v.strictObject({
      status: v.literal(DOCUMENT_PROCESSING_REQUIRED_STATUS),
      sourceVersionId: passthroughId(),
      remediation: documentProcessingRemediationProjection,
    }),
  ),
  projectionBranch(
    v.strictObject({
      status: v.literal("failed"),
      processingKind: v.literal(DOCUMENT_PROCESSING_KIND),
      runId: passthroughId(),
      sourceVersionId: passthroughId(),
      errorCode: v.literal(DOCUMENT_PROCESSING_FAILURE_CODE),
      retryable: v.boolean(),
    }),
  ),
  projectionBranch(
    v.strictObject({
      status: v.literal("unsupported"),
      sourceVersionId: passthroughId(),
      reason: v.string(),
    }),
  ),
]);

const documentSearchIndexStateProjection = v.variant("status", [
  projectionBranch(v.strictObject({ status: v.literal("not_applicable") })),
  projectionBranch(
    v.strictObject({
      status: v.literal("ready"),
      sourceVersionId: passthroughId(),
      updatedAt: v.string(),
    }),
  ),
  projectionBranch(
    v.strictObject({
      status: v.literal("pending"),
      sourceVersionId: passthroughId(),
    }),
  ),
  projectionBranch(
    v.strictObject({
      status: v.literal("failed"),
      runId: passthroughId(),
      sourceVersionId: passthroughId(),
      errorCode: v.literal("search_index_failed"),
      retryable: v.boolean(),
    }),
  ),
  projectionBranch(
    v.strictObject({
      status: v.literal("unsupported"),
      sourceVersionId: passthroughId(),
      reason: v.string(),
    }),
  ),
]);

/**
 * read_document, default branch: current version metadata + field values,
 * plus the version-history page when `include_versions` was requested.
 */
export const READ_DOCUMENT_DEFAULT_PROJECTION = v.strictObject({
  documentId: readDocumentEntityId(),
  kind: v.string(),
  name: contentText(),
  fields: v.array(documentFieldProjection),
  citationsStatus: v.optional(
    v.picklist([
      "not_indexed",
      "none_found",
      "indexed",
      "maximum_reached",
      "failed",
    ]),
  ),
  citations: v.optional(
    v.array(
      v.strictObject({
        kind: v.picklist(["decision", "provision"]),
        rawText: contentText(),
        start: v.number(),
        end: v.number(),
        page: v.nullable(v.number()),
        resolution: v.picklist([
          "resolved",
          "unresolved",
          "ambiguous",
          "not_checked",
        ]),
        decisionId: v.nullable(passthroughId()),
        eli: v.nullable(v.string()),
        readerPath: v.nullable(v.string()),
      }),
    ),
  ),
  hasMoreCitations: v.optional(v.boolean()),
  nextCitationsCursor: v.optional(v.nullable(passthroughId())),
  contentState: documentContentStateProjection,
  searchIndexState: documentSearchIndexStateProjection,
  versions: v.optional(v.array(documentVersionEntryProjection)),
  // Opaque `[versionNumber, entityVersionId]` cursor, not UUID-formatted.
  nextVersionsCursor: v.optional(v.nullable(passthroughId())),
});

/** read_document, `version_id` branch: one version's metadata + fields. */
export const READ_DOCUMENT_VERSION_PROJECTION = v.strictObject({
  documentId: readDocumentEntityId(),
  name: contentText(),
  version: v.strictObject({
    id: passthroughId(),
    versionNumber: v.number(),
    stamp: v.nullable(v.string()),
    label: v.nullable(v.string()),
    description: v.nullable(v.string()),
    createdAt: v.string(),
    fields: v.array(documentFieldProjection),
  }),
});

/**
 * read_document, `compare_with_version_id` branch: plain-text line diff
 * between two versions.
 */
export const READ_DOCUMENT_DIFF_PROJECTION = v.strictObject({
  documentId: readDocumentEntityId(),
  name: contentText(),
  diff: v.strictObject({
    // Entity-version handles, no chat ref kind.
    baseVersionId: passthroughId(),
    targetVersionId: passthroughId(),
    segments: v.array(
      v.variant("kind", [
        projectionBranch(
          v.strictObject({
            kind: v.picklist(["added", "removed", "unchanged", "gap"]),
            text: contentText(),
          }),
        ),
        projectionBranch(
          v.strictObject({
            kind: v.literal("changed"),
            runs: v.array(
              v.strictObject({
                kind: v.picklist(["same", "del", "ins"]),
                text: contentText(),
              }),
            ),
          }),
        ),
      ]),
    ),
  }),
});

/**
 * read_document, all three branches (`handleReadDocumentTool`,
 * `document-tools.ts`).
 */
export const READ_DOCUMENT_PROJECTION = v.union([
  projectionBranch(READ_DOCUMENT_DEFAULT_PROJECTION),
  projectionBranch(READ_DOCUMENT_VERSION_PROJECTION),
  projectionBranch(READ_DOCUMENT_DIFF_PROJECTION),
]);

/**
 * list_properties. Source of truth: `handleListPropertiesTool`
 * (`document-tools.ts`) — selected property columns mapped to
 * `{ id, name, valueType, status, writeMethod }`.
 */
export const LIST_PROPERTIES_PROJECTION = v.strictObject({
  properties: v.array(
    v.strictObject({
      id: chatRef("property"),
      name: v.string(),
      valueType: v.string(),
      status: v.string(),
      updatedAt: v.string(),
      writeMethod: v.picklist(["set_field_value", "unsupported"]),
    }),
  ),
  // Opaque `[createdAt, id]` cursor; not UUID-formatted.
  nextCursor: v.nullable(passthroughId()),
});

/**
 * What `detail: "full"` adds to the one task a list_tasks page names.
 * matter_id is optional on the call, so rows can span matters and each task
 * recovers its workspace from the record's own `matterId`.
 */
const LIST_TASKS_DETAIL_PROJECTION = v.strictObject({
  // The task a full read serves is the page's one record; its matter is
  // that record's `matterId`.
  taskId: chatEntityRef({ from: "outputPath", path: "tasks.0.matterId" }),
  updatedAt: v.string(),
  name: v.string(),
  status: v.nullable(v.string()),
  priority: v.nullable(v.string()),
  itemType: v.string(),
  dueDate: v.nullable(v.string()),
  startAt: v.nullable(v.string()),
  endAt: v.nullable(v.string()),
  location: v.nullable(v.string()),
  agendaKind: v.nullable(v.string()),
  assignees: v.array(
    v.strictObject({
      // Workspace-member (user) handle save_task assignee args accept.
      userId: passthroughId(),
      name: v.string(),
      role: v.string(),
    }),
  ),
  links: v.array(
    v.strictObject({
      // Entity-link handle save_task's unlink_link_id accepts.
      linkId: passthroughId(),
      linkType: v.string(),
      direction: v.string(),
      entity: v.strictObject({
        // Entity links are validated same-workspace at creation:
        // `createEntityLinkHandler` (entity-links-create.ts, shared by the
        // HTTP route and save_task) looks up both the source and target
        // entities scoped to one ambient `workspaceId` before inserting
        // the link row, so a linked entity always belongs to the task's
        // own matter, which the page's one record names.
        id: v.nullable(
          chatEntityRef({ from: "outputPath", path: "tasks.0.matterId" }),
        ),
        name: v.nullable(v.string()),
        kind: v.nullable(v.string()),
      }),
    }),
  ),
  // Above links.length when the task has more links than one read lists.
  linksTotal: v.number(),
});

/**
 * list_tasks. Rows are `listTasksPage` (`handlers/tasks/list-query.ts`);
 * `detail`, on the one task of a full read, is that task's fields, assignees
 * and entity links (`readTaskDetail` + the mappers in `handleListTasksTool`).
 */
export const LIST_TASKS_PROJECTION = v.strictObject({
  tasks: v.array(
    v.strictObject({
      id: chatEntityRef({ from: "sibling", key: "matterId" }),
      name: v.string(),
      status: v.nullable(v.string()),
      priority: v.nullable(v.string()),
      itemType: v.string(),
      dueDate: v.nullable(v.string()),
      matterId: chatRef("matter"),
      matterName: v.string(),
      matterReference: v.string(),
      detail: v.optional(LIST_TASKS_DETAIL_PROJECTION),
    }),
  ),
  // Opaque `[dueDate, id]` cursor embedding an entity id, not
  // UUID-formatted.
  nextCursor: v.nullable(passthroughId()),
});

/**
 * One clause-body paragraph (`ClauseParagraph`, `lib/clauses/types.ts`): the
 * text plus optional style/list/directive metadata. Org-authored data, no
 * ids.
 */
const clauseParagraphProjection = v.strictObject({
  text: contentText(),
  style: v.optional(v.string()),
  level: v.optional(v.number()),
  runs: v.optional(
    v.array(
      v.strictObject({
        text: contentText(),
        bold: v.optional(v.boolean()),
        italic: v.optional(v.boolean()),
      }),
    ),
  ),
  isDirective: v.optional(v.boolean()),
  directiveKind: v.optional(v.string()),
  directiveExpression: v.optional(v.string()),
  listKind: v.optional(v.string()),
  numbering: v.optional(
    v.strictObject({ kind: v.literal("levelOnly"), ilvl: v.number() }),
  ),
});

const clauseBodyProjection = v.array(clauseParagraphProjection);

/**
 * list_clauses, list branch. Source of truth: `handleListClausesTool`
 * (`knowledge-tools.ts`) forwarding `listClausesHandler` items, plus the
 * optional `listCategoriesHandler` catalog. Clause, category, and
 * clause-version ids are org-scoped library handles, not tenant refs. The
 * handler's `updatedBy` (last editor) is not projected: the tool drops it
 * with `withoutLibraryEditor` (`lib/library/last-editor.ts`), which records
 * why.
 */
const LIST_CLAUSES_ROWS_PROJECTION = v.strictObject({
  clauses: v.array(
    v.strictObject({
      id: passthroughId(),
      title: v.string(),
      categoryId: v.nullable(passthroughId()),
      language: v.nullable(v.string()),
      description: v.nullable(v.string()),
      currentVersion: v.number(),
      createdAt: v.string(),
      updatedAt: v.string(),
    }),
  ),
  categories: v.optional(
    v.array(
      v.strictObject({
        id: passthroughId(),
        parentId: v.nullable(passthroughId()),
        name: v.string(),
        description: v.nullable(v.string()),
        sortOrder: v.number(),
        createdAt: v.string(),
        updatedAt: v.string(),
      }),
    ),
  ),
  // Opaque `(createdAt, clauseId)` keyset cursor.
  nextCursor: v.nullable(passthroughId()),
});

/**
 * list_clauses, detail branch (`readClauseDetail` + `getClauseHandler`).
 * `metadata` is omitted by the handler; `createdBy` is the authoring user's id
 * (a `text` column, not a uuid column, but licensed defensively in case a
 * deployment's user ids happen to be uuid-shaped).
 */
const LIST_CLAUSES_DETAIL_PROJECTION = v.strictObject({
  clause: v.strictObject({
    id: passthroughId(),
    title: v.string(),
    categoryId: v.nullable(passthroughId()),
    description: v.nullable(v.string()),
    usageNotes: v.nullable(v.string()),
    language: v.nullable(v.string()),
    body: clauseBodyProjection,
    currentVersion: v.number(),
    createdBy: passthroughId(),
    createdAt: v.string(),
    updatedAt: v.string(),
    variants: v.array(
      v.strictObject({
        id: passthroughId(),
        label: v.string(),
        body: clauseBodyProjection,
        sortOrder: v.number(),
        createdAt: v.string(),
      }),
    ),
    versions: v.array(
      v.strictObject({
        id: passthroughId(),
        version: v.number(),
        createdAt: v.string(),
      }),
    ),
  }),
});

/** list_clauses, version branch (`getClauseVersionHandler`). */
const LIST_CLAUSES_VERSION_PROJECTION = v.strictObject({
  version: v.strictObject({
    id: passthroughId(),
    version: v.number(),
    body: clauseBodyProjection,
    createdAt: v.string(),
  }),
});

/**
 * list_clauses: the rows, and on the one clause of a full read either
 * `detail` (the current clause) or, when a version was asked for, `version`.
 */
export const LIST_CLAUSES_PROJECTION = v.strictObject({
  ...LIST_CLAUSES_ROWS_PROJECTION.entries,
  clauses: v.array(
    v.strictObject({
      ...LIST_CLAUSES_ROWS_PROJECTION.entries.clauses.item.entries,
      detail: v.optional(LIST_CLAUSES_DETAIL_PROJECTION.entries.clause),
      version: v.optional(LIST_CLAUSES_VERSION_PROJECTION.entries.version),
    }),
  ),
});

/**
 * The acceptable tier's ideal language (`idealLanguageSchema`,
 * `lib/workflow/playbook-positions.ts`): a clause-library link or inline
 * text. The clause id is the same org-scoped library handle `list_clauses`
 * licenses. The hand-written entry licensed a stale
 * `items[].standard.clauseId` path from the pre-v2 positions shape instead —
 * exactly the silent drift a hand list cannot surface; the derivation test
 * documents the swap.
 */
const playbookIdealLanguageProjection = v.variant("source", [
  projectionBranch(
    v.strictObject({
      source: v.literal("clause"),
      clauseId: passthroughId(),
      clauseVersion: v.optional(v.number()),
    }),
  ),
  projectionBranch(
    v.strictObject({ source: v.literal("inline"), text: contentText() }),
  ),
]);

/**
 * The Acceptable / Fallback / Not acceptable ladder (`tiersSchema`). Tier
 * rule and fallback-entry ids are client-supplied stable ids inside the
 * positions jsonb, UUID-shaped in practice; no chat tool accepts them, so
 * the projection strips them instead of passing UUID noise to the model.
 */
const playbookTiersProjection = v.strictObject({
  acceptable: v.strictObject({
    rules: v.array(
      v.strictObject({ id: strippedField(), text: contentText() }),
    ),
    ideal: v.optional(playbookIdealLanguageProjection),
  }),
  fallback: v.strictObject({
    entries: v.array(
      v.strictObject({
        id: strippedField(),
        text: contentText(),
        label: v.optional(v.string()),
      }),
    ),
  }),
  notAcceptable: v.strictObject({
    rules: v.array(
      v.strictObject({ id: strippedField(), text: contentText() }),
    ),
  }),
});

/**
 * A graded position's standard (`positionStandardSchema`): the authored tier
 * ladder, or the passages quoted from a reference document. A passage is
 * provenance only, every identifier stripped: its words live in the source
 * matter's rows behind row security and never travel inside a playbook.
 */
const playbookStandardProjection = v.variant("source", [
  projectionBranch(
    v.strictObject({
      source: v.literal("tiers"),
      tiers: playbookTiersProjection,
    }),
  ),
  projectionBranch(
    v.strictObject({
      source: v.literal("reference"),
      termKind: v.string(),
      passages: v.array(
        v.strictObject({
          id: strippedField(),
          workspaceId: strippedField(),
          entityId: strippedField(),
          fileFieldId: strippedField(),
          entityVersionId: strippedField(),
          blockId: strippedField(),
        }),
      ),
    }),
  ),
]);

// `content` is a `PropertyContent` config (a structural type descriptor with
// no stable leaf grammar across its variants): an unenumerated subtree, so
// the UUID backstop still guards its contents unlicensed.
const playbookAskManualProjection = v.strictObject({
  question: v.string(),
  content: unenumeratedJson(),
});

/**
 * A position's sources (`positionSourceSchema`): the documents it was taken
 * or revised from. `withReadableSources` has already removed the ones this
 * reader cannot open, so a chat ref is only created for a document they can
 * read. `entityId` is the id `save_playbook` accepts in `sources`.
 */
const playbookPositionSourcesProjection = v.optional(
  v.array(
    v.strictObject({
      workspaceId: chatRef("matter"),
      entityId: chatEntityRef({ from: "sibling", key: "workspaceId" }),
    }),
  ),
);

const playbookAskConfigProjection = v.variant("mode", [
  projectionBranch(
    v.strictObject({
      mode: v.literal("auto"),
      derived: v.optional(
        v.strictObject({
          question: v.string(),
          content: unenumeratedJson(),
          rulesHash: v.string(),
        }),
      ),
    }),
  ),
  projectionBranch(
    v.strictObject({
      mode: v.literal("manual"),
      question: v.string(),
      content: unenumeratedJson(),
    }),
  ),
]);

/**
 * One playbook position (`positionSchema`): the `extract` and `graded`
 * variants. `check` carries a recursive condition AST (`tConditionNode`):
 * unenumerated, so the backstop still guards it.
 */
const playbookPositionProjection = v.variant("mode", [
  projectionBranch(
    v.strictObject({
      mode: v.literal("extract"),
      // Client-supplied stable id that maps a position back to its
      // materialized column across edits; run_playbook accepts none of these,
      // but the id survives as a documented handle rather than UUID noise the
      // strict parse would refuse.
      sourceId: passthroughId(),
      issue: v.string(),
      ask: playbookAskManualProjection,
      guidance: v.optional(v.string()),
      sources: playbookPositionSourcesProjection,
      enabled: v.boolean(),
    }),
  ),
  projectionBranch(
    v.strictObject({
      mode: v.literal("graded"),
      sourceId: passthroughId(),
      issue: v.string(),
      severity: v.string(),
      standard: playbookStandardProjection,
      check: v.optional(unenumeratedJson()),
      ask: playbookAskConfigProjection,
      purpose: v.optional(v.string()),
      guidance: v.optional(v.string()),
      negotiation: v.optional(
        v.strictObject({
          rationale: v.optional(v.string()),
          talkingPoints: v.optional(v.array(v.string())),
          escalation: v.optional(v.string()),
        }),
      ),
      sources: playbookPositionSourcesProjection,
      enabled: v.boolean(),
    }),
  ),
]);

/**
 * list_playbooks, list branch. Source of truth:
 * `listPlaybookDefinitionsPage` (`handlers/playbooks/read.ts`), forwarded
 * as `{ items, nextCursor }` without the item's `updatedBy` (last editor),
 * which the tool drops with `withoutLibraryEditor`
 * (`lib/library/last-editor.ts`), where the decision is recorded.
 */
const LIST_PLAYBOOKS_ROWS_PROJECTION = v.strictObject({
  items: v.array(
    v.strictObject({
      id: passthroughId(),
      name: v.string(),
      description: v.nullable(v.string()),
      status: v.string(),
      createdAt: v.string(),
      updatedAt: v.string(),
    }),
  ),
  // Opaque `[playbookId]` cursor, base64url-encoded.
  nextCursor: v.nullable(passthroughId()),
});

/**
 * list_playbooks, detail branch (`getPlaybookDefinitionHandler`): the full
 * definition including the versioned positions jsonb.
 */
export const LIST_PLAYBOOKS_DETAIL_PROJECTION = v.strictObject({
  playbook: v.strictObject({
    id: passthroughId(),
    name: v.string(),
    description: v.nullable(v.string()),
    scope: v.nullable(
      v.strictObject({
        documentTypeKey: v.optional(v.string()),
        perspective: v.optional(v.string()),
        trigger: v.optional(v.string()),
      }),
    ),
    positions: v.strictObject({
      version: v.literal(3),
      items: v.array(playbookPositionProjection),
    }),
    status: v.string(),
    approvedAt: v.nullable(v.string()),
    createdAt: v.string(),
    updatedAt: v.string(),
  }),
});

/**
 * list_playbooks: the rows, and on the one playbook of a full read `detail`,
 * its whole definition.
 */
export const LIST_PLAYBOOKS_PROJECTION = v.strictObject({
  ...LIST_PLAYBOOKS_ROWS_PROJECTION.entries,
  whenToUse: v.string(),
  whenNotToUse: v.string(),
  items: v.array(
    v.strictObject({
      ...LIST_PLAYBOOKS_ROWS_PROJECTION.entries.items.item.entries,
      detail: v.optional(LIST_PLAYBOOKS_DETAIL_PROJECTION.entries.playbook),
    }),
  ),
});

/**
 * The time-entry columns both list_time_entries branches select
 * (`timeEntryColumns`, `billing-tools.ts`), plus the `userName` the handler
 * resolves. `entityId` is the entry's matter entity; `id`/`userId` are
 * billing/user handles, not tenant refs.
 */
const contextEntityReference = (
  workspaceSource: Parameters<typeof chatEntityRef>[0],
) =>
  v.nullable(
    v.union([
      projectionBranch(
        v.strictObject({
          type: v.literal("available"),
          id: chatEntityRef(workspaceSource),
        }),
      ),
      projectionBranch(v.strictObject({ type: v.literal("unavailable") })),
    ]),
  );

const timeEntryFieldEntries = () =>
  ({
    id: passthroughId(),
    // Every entry names its matter: a full read is reached by the entry's id
    // alone, so no input says which matter its entity belongs to.
    workspaceId: chatRef("matter"),
    activityGroup: v.picklist(TIME_ENTRY_ACTIVITY_GROUPS),
    entityId: v.nullable(
      chatEntityRef({ from: "sibling", key: "workspaceId" }),
    ),
    // One page is one matter's entries, so the first entry's matter is each
    // entry's matter.
    entityReference: contextEntityReference({
      from: "outputPath",
      path: "entries.0.workspaceId",
    }),
    userId: v.nullable(passthroughId()),
    dateWorked: v.string(),
    durationMinutes: v.number(),
    billedMinutes: v.number(),
    rateAtEntry: v.nullable(moneySchema),
    currency: v.string(),
    narrative: v.string(),
    narrativeLanguage: v.nullable(v.string()),
    invoiceNarrative: v.nullable(v.string()),
    billable: v.boolean(),
    noCharge: v.boolean(),
    status: v.string(),
    userName: v.nullable(v.string()),
  }) as const;

/**
 * list_time_entries: one matter's entries, or a page of the one entry a full
 * read names. An entry is already whole in a listing, so a full read adds
 * nothing to it. `visibility` is explicit because ordinary members and
 * interns receive only their own entries, not the matter total.
 */
export const LIST_TIME_ENTRIES_PROJECTION = v.strictObject({
  visibility: v.picklist([
    TIME_ENTRY_VISIBILITY.ALL_ENTRIES,
    TIME_ENTRY_VISIBILITY.OWN_ENTRIES,
  ]),
  entries: v.array(v.strictObject(timeEntryFieldEntries())),
  // Opaque `[dateWorked, id]` cursor, not UUID-formatted.
  nextCursor: v.nullable(passthroughId()),
});

/**
 * resolve_rate. Source of truth: `handleResolveRateTool` (`billing-tools.ts`)
 * — a rate amount in minor units, a currency code and the owner scope of the
 * table that priced it, or nulls when no rate table matches.
 */
export const RESOLVE_RATE_PROJECTION = v.strictObject({
  hourlyRate: v.nullable(moneySchema),
  currency: v.nullable(v.string()),
  source: v.nullable(v.picklist(RATE_TABLE_SCOPES)),
});

/** One invoiced line item's matter entity card (`{ id, name }`). */
const invoiceLineEntityProjection = () =>
  v.strictObject({
    id: chatEntityRef({ from: "sibling", key: "workspaceId" }),
    workspaceId: chatRef("matter"),
    name: v.string(),
  });

const invoiceEntityReferenceProjection = () =>
  v.nullable(
    v.union([
      projectionBranch(
        v.strictObject({
          type: v.literal("available"),
          workspaceId: chatRef("matter"),
          id: chatEntityRef({ from: "sibling", key: "workspaceId" }),
        }),
      ),
      projectionBranch(v.strictObject({ type: v.literal("unavailable") })),
    ]),
  );

/**
 * list_invoices. Source of truth: `handleListInvoicesTool`
 * (`billing-tools.ts`). Detail mode (invoice_id) may omit matter_id, so every
 * line item carries its own matter for reference mediation; list mode returns
 * no line items.
 */
/**
 * How an invoice stands: only payments make it paid; credit notes covering it
 * alone make it credited; payments beyond what credit leaves owe a refund.
 */
const INVOICE_SETTLEMENT_PROJECTION = v.variant("kind", [
  projectionBranch(v.strictObject({ kind: v.literal("open") })),
  projectionBranch(v.strictObject({ kind: v.literal("paid") })),
  projectionBranch(v.strictObject({ kind: v.literal("credited") })),
  projectionBranch(
    v.strictObject({ kind: v.literal("overpaid"), refundAmount: v.number() }),
  ),
]);

/** list_invoices, list branch: invoice cards, no line items. */
const LIST_INVOICES_ROWS_PROJECTION = v.strictObject({
  invoices: v.array(
    v.strictObject({
      id: passthroughId(),
      clientId: v.nullable(passthroughId()),
      matterShare: moneySchema,
      invoiceNumber: v.nullable(v.string()),
      documentType: v.picklist(NUMBER_SERIES_DOCUMENT_TYPES),
      originalInvoiceId: v.nullable(passthroughId()),
      reference: v.nullable(v.string()),
      status: v.string(),
      invoiceDate: v.string(),
      dueDate: v.nullable(v.string()),
      currency: v.string(),
      totalAmount: moneySchema,
      paidAmount: moneySchema,
      outstandingAmount: moneySchema,
      settlement: INVOICE_SETTLEMENT_PROJECTION,
    }),
  ),
  // Opaque `[createdAt, id]` cursor, not UUID-formatted.
  nextCursor: v.nullable(passthroughId()),
});

/**
 * list_invoices, detail branch: one invoice with its lines and totals, and its
 * attached time entries and expenses.
 */
const LIST_INVOICES_DETAIL_PROJECTION = v.strictObject({
  invoice: v.strictObject({
    id: passthroughId(),
    // A participating matter anchors invoice navigation; each source keeps its own.
    workspaceId: chatRef("matter"),
    clientId: v.nullable(passthroughId()),
    invoiceNumber: v.nullable(v.string()),
    documentType: v.picklist(NUMBER_SERIES_DOCUMENT_TYPES),
    originalInvoiceId: v.nullable(passthroughId()),
    reference: v.nullable(v.string()),
    status: v.string(),
    invoiceDate: v.string(),
    taxableSupplyDate: v.nullable(v.string()),
    dueDate: v.nullable(v.string()),
    currency: v.string(),
    totalAmount: moneySchema,
    paidAmount: moneySchema,
    outstandingAmount: moneySchema,
    settlement: INVOICE_SETTLEMENT_PROJECTION,
    notes: v.nullable(contentText()),
    sellerProfileId: v.nullable(passthroughId()),
    buyerName: v.nullable(v.string()),
    buyerRegistrationId: v.nullable(v.string()),
    buyerVatId: v.nullable(v.string()),
    buyerAddressLine1: v.nullable(v.string()),
    buyerAddressLine2: v.nullable(v.string()),
    buyerCity: v.nullable(v.string()),
    buyerPostalCode: v.nullable(v.string()),
    buyerCountry: v.nullable(v.string()),
    paidAt: v.nullable(v.string()),
    createdAt: v.string(),
    updatedAt: v.string(),
    timeEntries: v.array(
      v.strictObject({
        id: passthroughId(),
        workspaceId: chatRef("matter"),
        entityId: v.nullable(
          chatEntityRef({
            from: "sibling",
            key: "workspaceId",
          }),
        ),
        entityReference: invoiceEntityReferenceProjection(),
        dateWorked: v.string(),
        billedMinutes: v.number(),
        rateAtEntry: moneySchema,
        currency: v.string(),
        narrative: v.string(),
        invoiceNarrative: v.nullable(v.string()),
        noCharge: v.boolean(),
        status: v.string(),
        entity: v.nullable(invoiceLineEntityProjection()),
      }),
    ),
    expenses: v.array(
      v.strictObject({
        id: passthroughId(),
        workspaceId: chatRef("matter"),
        entityId: v.nullable(
          chatEntityRef({
            from: "sibling",
            key: "workspaceId",
          }),
        ),
        entityReference: invoiceEntityReferenceProjection(),
        dateIncurred: v.string(),
        amount: moneySchema,
        currency: v.string(),
        category: v.string(),
        description: v.string(),
        invoiceDescription: v.nullable(v.string()),
        billable: v.boolean(),
        markup: moneySchema,
        entity: v.nullable(invoiceLineEntityProjection()),
      }),
    ),
    lines: v.array(
      v.strictObject({
        id: passthroughId(),
        workspaceId: chatRef("matter"),
        workspace: v.strictObject({
          id: chatRef("matter"),
          name: v.string(),
          color: v.nullable(v.string()),
        }),
        recordedDescription: v.nullable(v.string()),
        recordedQuantity: v.nullable(v.string()),
        recordedUnit: v.nullable(v.string()),
        recordedUnitPrice: v.nullable(moneySchema),
        recordedNetAmount: v.nullable(moneySchema),
        position: v.number(),
        description: v.string(),
        quantity: v.string(),
        unit: v.nullable(v.string()),
        unitPrice: moneySchema,
        vatRateBps: v.number(),
        vatTreatment: v.string(),
        exemptionReason: v.nullable(contentText()),
        netAmount: moneySchema,
        vatAmount: moneySchema,
        grossAmount: moneySchema,
        source: v.string(),
        billingPurpose: v.string(),
        timeEntryId: v.nullable(passthroughId()),
        expenseId: v.nullable(passthroughId()),
      }),
    ),
    // Paid advances a final invoice deducts; totals already subtract them.
    advanceDeductions: v.array(
      v.strictObject({
        advanceInvoiceId: passthroughId(),
        advanceNumber: v.string(),
        advanceIssueDate: v.string(),
        amount: moneySchema,
        buckets: v.array(
          v.strictObject({
            vatRateBps: v.number(),
            vatTreatment: v.string(),
            netAmountMinor: moneySchema,
            vatAmountMinor: moneySchema,
            grossAmountMinor: moneySchema,
          }),
        ),
      }),
    ),
    totals: v.strictObject({
      netAmountMinor: moneySchema,
      vatAmountMinor: moneySchema,
      grossAmountMinor: moneySchema,
      vatBreakdown: v.array(
        v.strictObject({
          vatRateBps: v.number(),
          vatTreatment: v.string(),
          netAmountMinor: moneySchema,
          vatAmountMinor: moneySchema,
          grossAmountMinor: moneySchema,
        }),
      ),
    }),
  }),
});

/**
 * list_invoices: the invoice cards, and on the one invoice of a full read
 * `detail`, the invoice with its lines, totals, time entries and expenses.
 */
export const LIST_INVOICES_PROJECTION = v.strictObject({
  ...LIST_INVOICES_ROWS_PROJECTION.entries,
  invoices: v.array(
    v.strictObject({
      ...LIST_INVOICES_ROWS_PROJECTION.entries.invoices.item.entries,
      detail: v.optional(LIST_INVOICES_DETAIL_PROJECTION.entries.invoice),
    }),
  ),
});

/**
 * get_usage. Source of truth: `readOrgEntitlementHandler`
 * (`handlers/usage/entitlement/get.ts`): `{ entitlement: null }` when the
 * organization has no active plan, otherwise the plan/seat/period shape.
 * Entitlement and policy ids are org billing-plan handles, not tenant refs.
 */
export const GET_USAGE_NO_PLAN_PROJECTION = v.strictObject({
  entitlement: v.null(),
});

export const GET_USAGE_ENTITLED_PROJECTION = v.strictObject({
  entitlement: v.strictObject({
    id: passthroughId(),
    status: v.string(),
    seats: v.number(),
    source: v.string(),
    currentPeriodStart: v.string(),
    currentPeriodEnd: v.string(),
    cancelAtPeriodEnd: v.boolean(),
  }),
  policy: v.strictObject({
    id: passthroughId(),
    key: v.string(),
    displayName: v.string(),
    monthlyUsageUnitsPerSeat: v.number(),
  }),
  remainingUsageUnits: v.number(),
});

export const GET_USAGE_PROJECTION = v.union([
  projectionBranch(GET_USAGE_NO_PLAN_PROJECTION),
  projectionBranch(GET_USAGE_ENTITLED_PROJECTION),
]);

// The references a decision whose primary is not a docket answers to, its
// docket included where it has one, as many as a read shows. Absent beside a
// docket primary.
const decisionIdentifiersProjection = v.optional(
  v.array(
    v.strictObject({
      type: v.picklist(Object.values(DECISION_IDENTIFIER_TYPES)),
      value: v.string(),
    }),
  ),
);

const publisherCensusProjection = v.union(
  createPublisherCensusSchema((maxBytes) =>
    v.pipe(v.string(), v.maxLength(maxBytes)),
  ).options.map((option) => projectionBranch(option)),
);

const caseLawSourceHealthProjection = v.variant(
  "state",
  createCaseLawSourceHealthSchema(v.string()).options.map(({ entries }) =>
    projectionBranch(v.strictObject(entries)),
  ),
);

const caseLawPublishedCountUnreadableProjection = v.strictObject({
  type: v.literal(CASE_LAW_COMPLETENESS_REASON.PUBLISHED_COUNT_UNREADABLE),
  since: v.string(),
});

const caseLawCompletenessReasonProjection = v.variant("type", [
  projectionBranch(
    v.strictObject({
      type: v.picklist([
        CASE_LAW_COMPLETENESS_REASON.SELF_MEASURED,
        CASE_LAW_COMPLETENESS_REASON.SNAPSHOT_DENOMINATOR,
        CASE_LAW_COMPLETENESS_REASON.OPERATOR_STATED,
        CASE_LAW_COMPLETENESS_REASON.WINDOW_SUSPECT,
        CASE_LAW_COMPLETENESS_REASON.HELD_EXCEEDS_PUBLISHED,
        CASE_LAW_COMPLETENESS_REASON.UNITS_DIFFER,
        CASE_LAW_COMPLETENESS_REASON.PUBLISHED_COUNT_READ_NOT_RECORDED,
        CASE_LAW_COMPLETENESS_REASON.NOT_RECONCILED,
        CASE_LAW_COMPLETENESS_REASON.UPDATES_NOT_CURRENT,
      ]),
    }),
  ),
  projectionBranch(
    v.strictObject({
      type: v.picklist([
        CASE_LAW_COMPLETENESS_REASON.HELD_COUNT_STALE,
        CASE_LAW_COMPLETENESS_REASON.PUBLISHED_COUNT_STALE,
      ]),
      asOf: v.string(),
    }),
  ),
  projectionBranch(caseLawPublishedCountUnreadableProjection),
]);

const caseLawCompletenessMeasurementProjection = {
  stored: v.number(),
  storedAsOf: v.string(),
  reported: v.number(),
  reportedAsOf: v.string(),
  reportedBy: v.picklist(["publisher", "listing", "operator"]),
  publisherStatement: v.nullable(
    v.variant("type", [
      projectionBranch(
        v.strictObject({
          type: v.picklist(["stated-total", "search-results"]),
        }),
      ),
      projectionBranch(
        v.strictObject({
          type: v.literal("derived"),
          arithmetic: v.picklist(["sum", "difference"]),
        }),
      ),
    ]),
  ),
};

/** Complete, how many are missing, or not verified with every reason. */
const caseLawSourceCompletenessProjection = v.variant("state", [
  projectionBranch(
    v.strictObject({
      state: v.literal("complete"),
      ...caseLawCompletenessMeasurementProjection,
    }),
  ),
  projectionBranch(
    v.strictObject({
      state: v.literal("incomplete"),
      missing: v.number(),
      ...caseLawCompletenessMeasurementProjection,
    }),
  ),
  projectionBranch(
    v.strictObject({
      state: v.literal("unverified"),
      reasons: v.array(caseLawCompletenessReasonProjection),
      ...caseLawCompletenessMeasurementProjection,
    }),
  ),
  projectionBranch(
    v.strictObject({
      state: v.picklist(["not-measured-yet", "not-counted-yet"]),
      reasons: v.array(caseLawPublishedCountUnreadableProjection),
    }),
  ),
]);

const caseLawIngestionRunProjection = v.variant("state", [
  projectionBranch(v.strictObject({ state: v.literal("running") })),
  projectionBranch(
    v.strictObject({
      state: v.literal("not-running"),
      lastEventAt: v.nullable(v.string()),
    }),
  ),
]);

const {
  summary: publicationProofSummaryFields,
  year: publicationProofYearFields,
} = createPublicationProofFields((maxBytes) =>
  v.pipe(v.string(), v.maxLength(maxBytes)),
);

const caseLawStoredCountProjection = v.strictObject({
  decisions: v.number(),
  asOf: v.nullable(v.string()),
});

/** Coverage keeps grouped court rows explicit when the public data has no names. */
const CASE_LAW_COVERAGE_COUNTRIES_PROJECTION = projectionBranch(
  v.strictObject({
    asOf: v.string(),
    totals: v.strictObject({
      stored: caseLawStoredCountProjection,
    }),
    // refresh_pending: the figures are the last permitted answer, not a fresh one.
    freshness: v.strictObject({
      status: v.picklist(Object.values(CASE_LAW_COVERAGE_FRESHNESS)),
      ageSeconds: v.number(),
    }),
    // Every typed state below has its English sentence beside it; the
    // sentence never carries a fact the typed value does not.
    ingestionRun: caseLawIngestionRunProjection,
    ingestionRunSentence: v.nullable(v.string()),
    countries: v.array(
      v.strictObject({
        country: v.string(),
        availability: v.picklist(["searchable", "in-preparation"]),
        // The country's headline: its state, when its case law last changed
        // (the newest sync among the sources expected to update) and how
        // many of those sources are behind; each source states its own time.
        health: v.picklist(CASE_LAW_COUNTRY_HEALTHS),
        latestSourceSyncAt: v.nullable(v.string()),
        sourcesBehind: v.pipe(v.number(), v.integer(), v.minValue(0)),
        censusVerdict: v.picklist(CENSUS_VERDICTS),
        stored: caseLawStoredCountProjection,
        decisions: v.number(),
        decisionYearFrom: v.nullable(v.number()),
        decisionYearTo: v.nullable(v.number()),
        sources: v.array(
          v.strictObject({
            adapterKey: v.string(),
            name: v.string(),
            // `snapshot` sources hold one fixed release: nothing after
            // `snapshotDate` can arrive, whatever `lastSyncAt` says.
            edition: v.variant("type", [
              projectionBranch(v.strictObject({ type: v.literal("live") })),
              projectionBranch(
                v.strictObject({
                  type: v.literal("snapshot"),
                  snapshotDate: v.string(),
                }),
              ),
            ]),
            lastSyncAt: v.nullable(v.string()),
            storedAsOf: v.nullable(v.string()),
            health: caseLawSourceHealthProjection,
            healthSentence: v.string(),
            completeness: caseLawSourceCompletenessProjection,
            // The verdict first, then one sentence per reason.
            completenessSentences: v.array(v.string()),
            decisionYearFrom: v.nullable(v.number()),
            decisionYearTo: v.nullable(v.number()),
            pendingTextCount: v.number(),
            publisherCensus: publisherCensusProjection,
            knownGaps: v.variant("type", [
              projectionBranch(
                v.strictObject({
                  type: v.literal("not_reconciled"),
                  reason: v.string(),
                }),
              ),
              projectionBranch(
                v.strictObject({
                  type: v.literal("reconciled"),
                  basis: publicationCoverageBasisField,
                  summary: v.strictObject({
                    ...publicationProofSummaryFields,
                    missing: v.number(),
                    shortSlices: v.number(),
                    unlistedSlices: v.number(),
                    notYetSurveyedSlices: v.optional(v.number()),
                  }),
                  years: v.array(
                    v.variant("type", [
                      projectionBranch(
                        v.strictObject({
                          ...publicationProofYearFields,
                          type: v.literal("complete"),
                        }),
                      ),
                      projectionBranch(
                        v.strictObject({
                          ...publicationProofYearFields,
                          type: v.literal("rechecks_incomplete"),
                        }),
                      ),
                      projectionBranch(
                        v.strictObject({
                          ...publicationProofYearFields,
                          type: v.literal("gaps"),
                          missing: v.number(),
                          shortSlices: v.number(),
                        }),
                      ),
                      projectionBranch(
                        v.strictObject({
                          ...publicationProofYearFields,
                          type: v.literal("unlisted"),
                          missing: v.number(),
                          shortSlices: v.number(),
                          unlistedSlices: v.number(),
                          cannotFitSlices: v.optional(v.number()),
                          notYetSurveyedSlices: v.optional(v.number()),
                        }),
                      ),
                      projectionBranch(
                        v.strictObject({
                          ...publicationProofYearFields,
                          type: v.literal("not_yet_surveyed"),
                          missing: v.number(),
                          shortSlices: v.number(),
                          notYetSurveyedSlices: v.number(),
                        }),
                      ),
                    ]),
                  ),
                }),
              ),
            ]),
          }),
        ),
        courts: v.nullable(
          v.array(
            v.variant("type", [
              projectionBranch(
                v.strictObject({
                  type: v.literal("court"),
                  court: v.string(),
                  decisions: v.number(),
                }),
              ),
              projectionBranch(
                v.strictObject({
                  type: v.literal("tier"),
                  tier: v.picklist(COURT_TIER_LABELS),
                  courts: v.number(),
                  decisions: v.number(),
                }),
              ),
              projectionBranch(
                v.strictObject({
                  type: v.literal("other-courts"),
                  courts: v.nullable(v.number()),
                  decisions: v.number(),
                }),
              ),
            ]),
          ),
        ),
      }),
    ),
  }),
);

/**
 * case_law_coverage. A requested public country the corpus records nothing
 * for answers with its admission state, the same refusal search_case_law
 * returns, so every country the input advertises has a typed answer.
 */
export const CASE_LAW_COVERAGE_PROJECTION = v.pipe(
  v.union([
    projectionBranch(publicCountryUnavailableSchema),
    CASE_LAW_COVERAGE_COUNTRIES_PROJECTION,
  ]),
  v.description(PUBLICATION_YEAR_DESCRIPTION),
);

// Publisher-authored summaries, only those the publisher published: an
// absent field is left out rather than spelled as an absence block.
const decisionTextFieldProjections = {
  [DECISION_TEXT_FIELD.ABSTRACT]: v.optional(v.string()),
  [DECISION_TEXT_FIELD.HEADNOTE]: v.optional(v.string()),
  [DECISION_TEXT_FIELD.LEGAL_SENTENCE]: v.optional(v.string()),
  [DECISION_TEXT_FIELD.SUMMARY]: v.optional(v.string()),
} as const satisfies Record<
  DecisionTextFieldKey,
  v.OptionalSchema<v.StringSchema<undefined>, undefined>
>;

const citationTreatmentCountsProjection = v.strictObject({
  negative: v.optional(v.number()),
  neutral: v.optional(v.number()),
  positive: v.optional(v.number()),
  supportive: v.optional(v.number()),
  mixed: v.optional(v.number()),
  unclassified: v.optional(v.number()),
} satisfies Record<
  (typeof CITATION_TREATMENTS)[number],
  v.OptionalSchema<v.NumberSchema<undefined>, undefined>
>);

const topCitingItemsProjection = v.array(
  v.strictObject({
    url: v.optional(v.string()),
    caseNumber: v.string(),
    court: v.string(),
    date: v.optional(v.string()),
    decisionId: passthroughId(),
  }),
);

// A citing or cited decision as the summary names it: no row ids, and an id
// only where another tool can act on it.
const doctrineCountsProjection = v.strictObject({
  distinguishes: v.number(),
  limits: v.number(),
  not_stated: v.number(),
  unread: v.number(),
} satisfies Record<DoctrineTreatment | "unread", v.GenericSchema>);
const doctrineSummaryProjection = v.variant("status", [
  projectionBranch(v.strictObject({ status: v.literal("unavailable") })),
  projectionBranch(
    v.strictObject({
      status: v.literal("available"),
      counts: doctrineCountsProjection,
      capped: v.boolean(),
      candidateWindow: v.literal(CASE_LAW_CITATION_SUMMARY_SCAN_LIMIT),
    }),
  ),
]);

const caseLawCitationSummaryProjection = v.strictObject({
  citedBy: v.strictObject({
    doctrineCounts: doctrineSummaryProjection,
    // Citing references: a decision citing this one twice counts twice.
    count: v.number(),
    // A lower-bound count. Ranking precision is carried independently by top.
    capped: v.optional(v.literal(true)),
    polarity: v.optional(citationTreatmentCountsProjection),
    top: v.variant("precision", [
      projectionBranch(
        v.strictObject({
          precision: v.literal("exact"),
          items: topCitingItemsProjection,
        }),
      ),
      projectionBranch(
        v.strictObject({
          precision: v.literal("bounded"),
          candidateWindow: v.literal(CASE_LAW_CITATION_SUMMARY_SCAN_LIMIT),
          items: topCitingItemsProjection,
        }),
      ),
    ]),
  }),
  cites: v.strictObject({
    doctrineCounts: doctrineSummaryProjection,
    count: v.number(),
    capped: v.optional(v.literal(true)),
    decisions: v.optional(
      v.array(
        v.union([
          projectionBranch(
            v.strictObject({
              url: v.optional(v.string()),
              caseNumber: v.string(),
              // Held by the corpus: read_case_law_decision takes it.
              decisionId: passthroughId(),
            }),
          ),
          // Not held: a reference or its text disposition.
          projectionBranch(
            v.strictObject({
              citation: v.nullable(v.string()),
              textWithheldReason: v.nullable(
                v.literal(DECISION_TEXT_WITHHELD_REASON.SOURCE_LICENCE),
              ),
            }),
          ),
        ]),
      ),
    ),
    more: v.optional(v.literal(true)),
  }),
});

/** v0.9.136 decision shape. Keep additions alongside these released fields. */
export const RELEASED_DECISION_PROJECTION = v.strictObject({
  appealReviews: v.optional(DECISION_REVIEWS_PROJECTION),
  extractionWarnings: extractionWarningsSchema,
  // The shared link contract: `url` is the reader's page (the publisher's
  // when the app has none) and `source_url` the publisher's, beside it only
  // when `url` is the reader's.
  url: v.optional(v.nullable(publicUrl())),
  source_url: v.optional(publicUrl()),
  caseNumber: v.string(),
  caseNumberType: caseNumberTypeProjection,
  citations: v.optional(
    v.union([
      projectionBranch(caseLawCitationSummaryProjection),
      projectionBranch(
        v.strictObject({
          status: v.literal("unavailable"),
          reason: v.literal("country_not_search_admitted"),
          country: v.string(),
        }),
      ),
    ]),
  ),
  country: v.optional(v.string()),
  court: v.optional(v.string()),
  // The court's short form as a lawyer writes it (ÚS, NS, NSS, SN, CJEU),
  // derived from the decision's ECLI or the jurisdiction's apex-court
  // names. Absent where nothing states one: it is never guessed, so a
  // caller quoting it is quoting the court's own abbreviation.
  courtAbbreviation: v.optional(v.string()),
  decisionDate: v.optional(v.string()),
  decisionId: passthroughId(),
  // Set when the entry was read as another language's version of this id.
  requestedDecisionId: v.optional(passthroughId()),
  decisionType: v.optional(v.string()),
  ecli: v.optional(v.string()),
  identifiers: decisionIdentifiersProjection,
  // The identifiers the decision stores beyond those listed; absent when none.
  identifiersOmitted: v.optional(v.number()),
  identifiersOmittedByType: v.optional(decisionIdentifierOmissionCountsSchema),
  language: v.optional(v.string()),
  // Publisher metadata less every value the fields beside it already state.
  metadata: v.optional(unenumeratedJson()),
  // Chat attaches the selected branch to an object. Lift the target
  // union to its quotation item so even the decision literal has an owner.
  provisionQuotations: v.optional(
    v.strictObject({
      ...provisionQuotationsSchema.entries,
      items: v.pipe(
        v.array(
          v.union(
            quotationSchema.entries.target.options.map((target) =>
              projectionBranch(
                v.strictObject({ ...quotationSchema.entries, target }),
              ),
            ),
          ),
        ),
        v.maxLength(MAX_QUOTATIONS),
      ),
    }),
  ),
  publisherMetadataConflicts: v.optional(
    v.pipe(
      v.array(
        v.variant(
          publisherMetadataConflictSchema.key,
          publisherMetadataConflictSchema.options.map((option) =>
            projectionBranch(option),
          ),
        ),
      ),
      v.minLength(1),
      v.maxLength(PUBLISHER_METADATA_CONFLICT_LIMIT),
    ),
  ),
  textFields: v.optional(v.strictObject(decisionTextFieldProjections)),
  // The publisher's name, where it is not the court's.
  source: v.optional(v.string()),
  text: v.optional(v.string()),
  page: v.optional(v.number()),
  pageCount: v.optional(v.number()),
  charCount: v.optional(v.number()),
  bodySource: v.optional(decisionBodySourceProjection),
  textSource: v.optional(
    v.pipe(
      v.picklist(Object.values(DECISION_TEXT_SOURCE)),
      v.description(
        "Canonical text for pages, query passages and outline offsets: AST blocks when available, otherwise stored fulltext.",
      ),
    ),
  ),
  // Short token naming this exact text, present whenever text is returned.
  textVersion: v.optional(v.string()),
  // The caller's text_version named an older text: its page numbers may now
  // address other passages.
  versionChanged: v.optional(v.literal(true)),
  outline: v.optional(
    v.pipe(
      v.array(
        v.strictObject({
          title: v.pipe(
            v.string(),
            v.description(
              "Verbatim AST heading or bounded numbered paragraph opening, in document order. Every AST heading is included.",
            ),
          ),
          page: v.pipe(
            v.number(),
            v.description(
              "The page holding this heading at this call's window size.",
            ),
          ),
          url: v.optional(v.string()),
        }),
      ),
      v.description(
        'Navigation entries for one decision, supplied by default on page 1 or requested with include: ["outline"], when AI use of the text is permitted.',
      ),
    ),
  ),
  outlineNumberedEntriesTruncated: v.optional(
    v.pipe(
      v.literal(true),
      v.description(
        "All AST headings are included; numbered-line entries only fill the remaining space up to 100 entries and some were omitted.",
      ),
    ),
  ),
  // Instead of the text window when the call passed `query`.
  matches: v.optional(
    v.strictObject({
      hitCount: v.number(),
      numbering: v.pipe(
        v.picklist(DECISION_PARAGRAPH_NUMBERING),
        v.description(
          "court: paragraphs carry the court's own numbers; a paragraph that has one is labelled and linked (#par=) by it. none: no stored paragraph carries one, so cite the decision, never a position.",
        ),
      ),
      paragraphs: v.array(
        v.strictObject({
          otherEdition: v.optional(v.string()),
          position: v.pipe(
            v.number(),
            v.description(
              "Stella 1-based passage position, independent of the court's numbering: never a paragraph number to cite.",
            ),
          ),
          label: v.pipe(
            v.nullable(v.string()),
            v.description(
              "The court's paragraph number when the url ends #par= with it; otherwise a number the paragraph prints at its start (never a court pinpoint), or null.",
            ),
          ),
          headingPath: v.pipe(
            v.array(v.string()),
            v.description(
              "Verbatim enclosing AST heading titles, outermost first; empty when none. No inferred speaker or role.",
            ),
          ),
          text: contentText(),
          hit: v.optional(v.literal(true)),
          url: v.optional(v.string()),
        }),
      ),
      truncated: v.optional(v.literal(true)),
      nextMatchesCursor: v.optional(
        v.pipe(
          v.string(),
          v.description(
            "Pass as matches_cursor with the same single decision id, query, section and preferred_language to read the next matches.",
          ),
        ),
      ),
      section: v.optional(
        v.strictObject({
          status: v.picklist(["found", "not_found"]),
          heading: v.optional(v.string()),
          position: v.optional(v.number()),
          hitsBefore: v.optional(v.number()),
          reason: v.optional(
            v.picklist(["no_assessment_heading", "language_unsupported"]),
          ),
        }),
      ),
      // Only on an empty answer: which words matched nothing, and the next call.
      warnings: v.optional(
        v.array(
          v.strictObject({
            code: v.picklist(DECISION_QUERY_WARNING_CODES),
            audience: v.picklist(["agent", "user"]),
            message: v.string(),
            hint: v.string(),
          }),
        ),
      ),
    }),
  ),
  // Why there is no text, when there is none. At most one is present, and
  // they are separate fields because the next call differs: a licence bars AI
  // use of wording this corpus holds and will not change, while an
  // unavailable document is one the publisher never served here, so the
  // metadata and citations below are all there is to read.
  textWithheldReason: v.optional(v.string()),
  textUnavailableReason: v.optional(v.string()),
  bodyUnavailableReason: v.optional(v.enum(DECISION_BODY_UNAVAILABLE_REASON)),
});

const directionBasisProjection = v.strictObject({
  tracking: v.picklist(CITATION_TRACKINGS),
  doctrine: v.picklist(["read", "not_read", "unavailable"]),
});

const caseLawDecisionProjection = v.strictObject({
  ...RELEASED_DECISION_PROJECTION.entries,
  citationBasis: v.optional(
    v.strictObject({
      citedBy: directionBasisProjection,
      cites: directionBasisProjection,
    }),
  ),
  // The court's own legal sentences about the decision, published apart from
  // it under the source named here. Never text of the decision.
  courtLegalSentences: v.optional(
    v.array(
      v.strictObject({
        source: v.string(),
        source_url: v.optional(publicUrl()),
        sentences: v.array(
          v.strictObject({
            kind: v.picklist(COURT_SENTENCE_KINDS),
            text: v.string(),
          }),
        ),
        keywords: v.array(v.string()),
      }),
    ),
  ),
});

/**
 * read_case_law_decision. Source of truth: `handleReadCaseLawDecisionTool`
 * (`stella-tools.ts`) over `readGatedDecisionWithDocument` and
 * `readGatedDecisionCitationDigest`. One entry per requested decision id, in
 * input order: a batch read reports per entry rather than failing whole, so
 * the union is discriminated on `status` and every absence carries its own
 * message. The only ids are public case-law decision ids another call takes;
 * there are no row ids. `metadata` is an unenumerated public jsonb subtree.
 */
export const READ_CASE_LAW_DECISION_PROJECTION = v.strictObject({
  items: v.array(
    v.variant("status", [
      projectionBranch(
        v.strictObject({
          decision: caseLawDecisionProjection,
          decisionId: passthroughId(),
          // Present when the requested id was absorbed into the decision
          // returned, so `decision.decisionId` is the id to cite from now on,
          // and when the requested page is past the last one.
          message: v.optional(v.string()),
          status: v.literal(DECISION_READ_STATUS.found),
        }),
      ),
      projectionBranch(
        v.strictObject({
          decision: caseLawDecisionProjection,
          decisionId: passthroughId(),
          message: v.string(),
          status: v.literal(DECISION_READ_STATUS.pending),
        }),
      ),
      ...DECISION_READ_ABSENCE_STATUSES.map((status) =>
        projectionBranch(
          v.strictObject({
            decisionId: passthroughId(),
            message: v.string(),
            status: v.literal(status),
          }),
        ),
      ),
    ]),
  ),
});

export { READ_CASE_LAW_CITATIONS_PROJECTION } from "./case-law-citation-projection";

// These dates have already passed calendar validation at ingestion; the wire
// declares their shape without embedding a runtime-only admission function.
const amendmentWireDateProjection = v.pipe(
  v.string(),
  v.maxLength(10),
  v.regex(/^\d{4}-\d{2}-\d{2}$/u),
);
const amendmentEffectBranches = [
  projectionBranch(
    v.strictObject({
      ...legislationAmendmentEffectSchema.options[0].entries,
      on: amendmentWireDateProjection,
    }),
  ),
  projectionBranch(
    v.strictObject({
      ...legislationAmendmentEffectSchema.options[1].entries,
      text: v.nullable(contentText()),
    }),
  ),
  projectionBranch(
    v.strictObject({
      ...legislationAmendmentEffectSchema.options[2].entries,
      condition: v.strictObject({
        text: contentText(),
        label: v.nullable(contentText()),
      }),
      workingDate: v.nullable(amendmentWireDateProjection),
      actualDate: v.nullable(amendmentWireDateProjection),
    }),
  ),
] as const;
const amendmentInputEffectProjection = v.variant(
  "type",
  amendmentEffectBranches,
);
const amendmentResolvedEffectProjection = v.variant("type", [
  ...amendmentEffectBranches,
  projectionBranch(v.strictObject({ type: v.literal("conflicting") })),
]);
const amendmentRelationProjection = v.strictObject({
  publisherId: v.string(),
  amendingEli: v.string(),
  amendingTitle: v.nullable(v.string()),
  amendingAnchor: v.nullable(v.string()),
  affectedAnchor: v.string(),
  changeKind: v.picklist(LEGISLATION_AMENDMENT_CHANGE_KINDS),
  effective: amendmentInputEffectProjection,
  publisherInstruction: v.nullable(contentText()),
});
const amendmentPositiveEvidenceFields = {
  observedAt: v.string(),
  relation: amendmentRelationProjection,
  retainedConditional: v.optional(
    v.strictObject({
      observedAt: v.string(),
      relation: amendmentRelationProjection,
    }),
  ),
};
const amendmentObservationProjection = v.variant("status", [
  projectionBranch(
    v.strictObject({
      status: v.literal("present"),
      channel: v.string(),
      ...amendmentPositiveEvidenceFields,
    }),
  ),
  projectionBranch(
    v.strictObject({
      status: v.literal("historical"),
      channel: v.string(),
      ...amendmentPositiveEvidenceFields,
    }),
  ),
  projectionBranch(
    v.strictObject({
      status: v.literal("absent"),
      channel: v.string(),
      observedAt: v.string(),
      lastPositive: v.nullable(v.strictObject(amendmentPositiveEvidenceFields)),
    }),
  ),
]);
const amendmentCoverageFields = {
  complete: { type: v.literal("complete") },
  partial: {
    type: v.literal("partial"),
    unlocatedRelations: v.number(),
    reason: v.string(),
  },
  "not-stated": { type: v.literal("not-stated"), reason: v.string() },
} as const satisfies Record<
  LegislationAmendmentCoverage["type"],
  v.ObjectEntries
>;
const amendmentCoverageReportProjection = v.variant("type", [
  projectionBranch(v.strictObject(amendmentCoverageFields.complete)),
  projectionBranch(v.strictObject(amendmentCoverageFields.partial)),
  projectionBranch(v.strictObject(amendmentCoverageFields["not-stated"])),
]);
const amendmentCoverageAggregationFields = {
  aggregation: v.optional(
    v.strictObject({
      representativeChannel: v.string(),
      channels: v.array(
        v.strictObject({
          channel: v.string(),
          coverage: amendmentCoverageReportProjection,
        }),
      ),
      distinctUnlocatedTotal: v.variant("type", [
        projectionBranch(
          v.strictObject({ type: v.literal("exact"), count: v.number() }),
        ),
        projectionBranch(v.strictObject({ type: v.literal("unknown") })),
      ]),
    }),
  ),
};

/**
 * The window of a Work's consolidated versions a statute read returns.
 * Newest validity window first, bounded by the versions page size: enough to
 * see which consolidations exist, not the whole amendment history.
 */
const STATUTE_AMENDMENT_PAGE_PROJECTION = v.strictObject({
  items: v.array(
    v.strictObject({
      publisherId: v.string(),
      duplicatePublisherIds: v.array(v.string()),
      amendingEli: v.string(),
      amendingTitle: v.nullable(v.string()),
      affectedAnchor: v.string(),
      changeKind: v.picklist(LEGISLATION_AMENDMENT_CHANGE_KINDS),
      effectiveDate: v.nullable(v.string()),
      effectiveText: v.nullable(v.string()),
      effective: amendmentResolvedEffectProjection,
      observations: v.array(amendmentObservationProjection),
    }),
  ),
  observedAt: v.nullable(v.string()),
  coverage: v.variant("type", [
    projectionBranch(v.strictObject({ type: v.literal("not-tracked") })),
    projectionBranch(
      v.strictObject({
        ...amendmentCoverageFields.complete,
        ...amendmentCoverageAggregationFields,
      }),
    ),
    projectionBranch(
      v.strictObject({
        ...amendmentCoverageFields.partial,
        ...amendmentCoverageAggregationFields,
      }),
    ),
    projectionBranch(
      v.strictObject({
        ...amendmentCoverageFields["not-stated"],
        ...amendmentCoverageAggregationFields,
      }),
    ),
  ]),
  truncated: v.boolean(),
});

const STATUTE_VERSION_PROJECTION = v.strictObject({
  amendedBy: STATUTE_AMENDMENT_PAGE_PROJECTION,
  documentId: passthroughId(),
  resourceName: passthroughId(),
  // The window says when the wording was on record; only the status says
  // whether the version is in force.
  status: v.picklist(LEGISLATION_DOCUMENT_STATUSES),
  versionValidFrom: v.nullable(v.string()),
  versionValidTo: exclusiveEndSchema,
  ...statuteExpressionLabel,
});

/**
 * search_legislation. Source of truth: `handleSearchLegislationTool`
 * (`legislation-tools.ts`) mapping `searchLegislationHandler` hits. Document
 * ids are public legislation corpus ids, not tenant refs.
 */
export const SEARCH_LEGISLATION_PROJECTION = v.union([
  projectionBranch(publicCountryUnavailableSchema),
  projectionBranch(
    v.strictObject({
      // Opaque corpus-search cursor, base64url-encoded.
      nextCursor: v.nullable(passthroughId()),
      paginationOutcome: v.optional(
        SEARCH_PAGINATION_OUTCOME_PROJECTION_SCHEMA,
      ),
      results: v.array(
        v.strictObject({
          // The reader is primary when served; otherwise use the publisher.
          url: v.nullable(publicUrl()),
          source_url: v.optional(publicUrl()),
          country: v.string(),
          documentId: passthroughId(),
          documentType: v.nullable(v.string()),
          effectiveDate: v.nullable(v.string()),
          wordingCheck: wordingDateSchema,
          inlineScriptWarning: statuteTextGapsProjection.inlineScriptWarning,
          windowEnd: statuteExpressionLabel.windowEnd,
          versionValidFrom: v.nullable(v.string()),
          versionValidTo: exclusiveEndSchema,
          eli: v.string(),
          language: v.string(),
          match: v.strictObject({
            type: v.picklist(LEGISLATION_SEARCH_MATCH_TYPES),
          }),
          resourceName: passthroughId(),
          score: v.number(),
          snippet: v.nullable(contentText()),
          status: v.string(),
          title: v.string(),
        }),
      ),
      total: searchTotalProjection,
    }),
  ),
]);

/**
 * read_statute. Source of truth: `handleReadStatuteTool`
 * (`legislation-tools.ts`) over the point-in-time resolver, the public
 * document read and the version list. All ids are public legislation corpus
 * ids. The publisher's `metadata` bag never reaches this surface: the public
 * read strips it.
 */
export const READ_STATUTE_PROJECTION = v.strictObject({
  // Opaque cursor to the next text window, or with `query` to the next page
  // of matches. The version and outline pages describe the whole
  // consolidation and do not continue.
  nextCursor: v.nullable(passthroughId()),
  statute: v.strictObject({
    wordingCheck: wordingCheckSchema,
    // Nullable for the same reasons as search_legislation's `url`.
    url: v.nullable(publicUrl()),
    source_url: v.optional(publicUrl()),
    charCount: v.nullable(v.number()),
    country: v.string(),
    documentId: passthroughId(),
    documentType: v.nullable(v.string()),
    effectiveDate: v.nullable(v.string()),
    eli: v.string(),
    language: v.string(),
    // The consolidation's heading blocks in document order. Each `anchorId`
    // is what read_statute_provisions and read_provision_history take as
    // `anchor`, in the publisher's own scheme. A bounded outline keeps the
    // division headings first and counts what it left out in
    // `outlineOmitted` (null when nothing was).
    outline: v.optional(
      v.array(
        v.strictObject({
          anchorId: passthroughId(),
          level: v.number(),
          text: contentText(),
        }),
      ),
    ),
    outlineOmitted: v.optional(
      v.nullable(
        v.strictObject({ divisions: v.number(), provisions: v.number() }),
      ),
    ),
    // Released clients read this flag; it is true exactly when
    // `outlineOmitted` is set.
    outlineTruncated: v.optional(v.boolean()),
    // Instead of the text window, outline and versions when the call passed
    // `query`: the provisions holding it, in document order.
    matches: v.optional(
      v.strictObject({
        hitCount: v.pipe(
          v.number(),
          v.description("Provisions in the whole consolidation holding it."),
        ),
        provisions: v.array(
          v.strictObject({
            anchor: passthroughId(),
            heading: v.nullable(contentText()),
            headingPath: v.pipe(
              v.array(v.string()),
              v.description(
                "Verbatim titles of the enclosing headings (part, title, chapter), outermost first.",
              ),
            ),
            hitCount: v.number(),
            // Absent where the source bars AI use of its wording.
            snippet: v.optional(contentText()),
          }),
        ),
      }),
    ),
    resourceName: passthroughId(),
    status: v.string(),
    text: v.nullable(contentText()),
    ...statuteTextGapsProjection,
    // Present only where the source permits displaying wording but bars
    // derived AI use; the metadata, outline and versions still answer.
    textWithheldReason: v.optional(v.string()),
    title: v.string(),
    truncated: v.boolean(),
    versionValidFrom: v.nullable(v.string()),
    versionValidTo: exclusiveEndSchema,
    ...statuteExpressionLabel,
    // Always a page; the declared type still admits the null released clients
    // accept.
    pendingChanges: v.nullable(STATUTE_AMENDMENT_PAGE_PROJECTION),
    versions: v.optional(v.array(STATUTE_VERSION_PROJECTION)),
  }),
});

/**
 * search_boe_legislation, all four branches
 * (`handleSearchBoeLegislationTool`, `research-admin-tools.ts`). Live BOE
 * service, not the stella legislation corpus: that one is
 * `SEARCH_LEGISLATION_PROJECTION` above. Public BOE statutory data
 * throughout; the BOE
 * envelopes (`metadata`/`analysis`/`structure`) are deliberately `unknown` in
 * `@stll/boe` (undocumented upstream schema), so they project as
 * unenumerated subtrees the backstop still guards. Ids are BOE identifiers
 * (`BOE-A-…`), never UUID-formatted in practice (`lawId` is schema-validated
 * against the BOE id pattern; `blockId` and `data[].identificador` are
 * licensed defensively since `blockId` is an unvalidated request-argument
 * echo).
 */
export const SEARCH_BOE_LEGISLATION_PROJECTION = v.union([
  // block branch: one article/disposition as raw XML.
  projectionBranch(
    v.strictObject({
      lawId: passthroughId(),
      blockId: passthroughId(),
      block: v.string(),
    }),
  ),
  // related branch: `findRelatedLaws` (`@stll/boe`).
  projectionBranch(
    v.strictObject({
      lawId: passthroughId(),
      relationType: v.string(),
      analysis: unenumeratedJson(),
    }),
  ),
  // default read branch: `{ law, structure }` (`getConsolidatedLaw` +
  // `getLawStructure`).
  projectionBranch(
    v.strictObject({
      law: v.strictObject({
        lawId: passthroughId(),
        metadata: unenumeratedJson(),
        analysis: unenumeratedJson(),
        fullText: v.nullable(v.string()),
        eli: v.nullable(v.string()),
      }),
      structure: unenumeratedJson(),
    }),
  ),
  // search branch: the raw `BoeSearchResponse` envelope (every field
  // optional upstream).
  projectionBranch(
    v.strictObject({
      data: v.optional(
        v.array(
          v.strictObject({
            identificador: passthroughId(),
            titulo: v.optional(v.string()),
            fecha_publicacion: v.optional(v.string()),
            fecha_disposicion: v.optional(v.string()),
            fecha_actualizacion: v.optional(v.string()),
            fecha_vigencia: v.optional(v.string()),
            numero_oficial: v.optional(v.string()),
            diario: v.optional(v.string()),
            diario_numero: v.optional(v.string()),
            vigencia_agotada: v.optional(v.string()),
            ambito: v.optional(
              v.strictObject({
                codigo: v.optional(v.string()),
                texto: v.optional(v.string()),
              }),
            ),
            departamento: v.optional(
              v.strictObject({
                codigo: v.optional(v.string()),
                texto: v.optional(v.string()),
              }),
            ),
            rango: v.optional(
              v.strictObject({
                codigo: v.optional(v.string()),
                texto: v.optional(v.string()),
              }),
            ),
            estado_consolidacion: v.optional(
              v.strictObject({
                codigo: v.optional(v.string()),
                texto: v.optional(v.string()),
              }),
            ),
            // The gazette's own ELI and consolidated-text URLs, which may
            // embed the publisher's own UUID — never a Stella tenant id, so
            // they are forwarded unchanged.
            url: v.nullable(publicUrl()),
            url_eli: v.optional(publicUrl()),
            url_html_consolidada: v.optional(publicUrl()),
          }),
        ),
      ),
      status: v.optional(
        v.strictObject({
          code: v.optional(v.string()),
          text: v.optional(v.string()),
        }),
      ),
    }),
  ),
]);

/**
 * One cross-registry hit (`BusinessRegistryHit`,
 * `lib/business-registries/dispatch.ts`). `id` is the external registry's
 * own identifier (company/registration number), plain public data — not a
 * UUID handle, so it needs no license. `details` is the adapter-specific
 * upstream payload (a different typed shape per registry): an unenumerated
 * subtree the backstop still guards.
 */
const businessRegistryHitProjection = v.strictObject({
  registry: v.string(),
  id: v.string(),
  name: v.string(),
  legalForm: v.nullable(v.string()),
  address: v.nullable(
    v.strictObject({
      line1: v.nullable(v.string()),
      line2: v.nullable(v.string()),
      postalCode: v.nullable(v.string()),
      city: v.nullable(v.string()),
      region: v.nullable(v.string()),
      country: v.nullable(v.string()),
      textAddress: v.nullable(v.string()),
    }),
  ),
  // The registry's own record URL, which some registries key by a
  // UUID-formatted entry id — never a Stella tenant id, so it is forwarded
  // unchanged.
  registryUrl: publicUrl(),
  details: v.optional(unenumeratedJson()),
  provenance: v.optional(
    v.strictObject({
      identifierSource: v.literal("web-search"),
      recordSource: v.literal("official-registry"),
    }),
  ),
});

/**
 * lookup_business_registry. Source of truth: `executeRegistryLookup`'s
 * `RegistryLookupResponse` union, forwarded verbatim by
 * `handleLookupBusinessRegistryTool` (`matter-tools.ts`).
 */
export const LOOKUP_BUSINESS_REGISTRY_PROJECTION = v.variant("type", [
  projectionBranch(
    v.strictObject({
      type: v.literal("lookup"),
      registry: v.string(),
      hit: v.nullable(businessRegistryHitProjection),
    }),
  ),
  projectionBranch(
    v.strictObject({
      type: v.literal("search"),
      registry: v.string(),
      hits: v.array(businessRegistryHitProjection),
      withheldMatches: v.optional(v.number()),
      withheldNote: v.optional(v.string()),
    }),
  ),
  projectionBranch(
    v.strictObject({
      type: v.literal("name-search-not-found"),
      registry: v.string(),
      candidates: v.array(
        v.strictObject({
          id: v.string(),
          reason: v.picklist(["no-official-record", "name-mismatch"]),
          officialName: v.optional(v.string()),
        }),
      ),
    }),
  ),
  projectionBranch(
    v.strictObject({
      type: v.literal("name-search-unavailable"),
      registry: v.string(),
      reason: v.literal("web-search-unavailable"),
    }),
  ),
]);

const entityCheckSourceProjection = v.strictObject({
  name: v.string(),
  authority: v.string(),
  url: publicUrl(),
});

const entityCheckSubjectProjection = v.variant("type", [
  v.strictObject({ type: v.literal("company-id"), value: v.string() }),
  v.strictObject({
    type: v.literal("tax-id"),
    value: v.string(),
    // Set when the check derived the tax ID from a company ID.
    derivedFrom: v.nullable(
      v.strictObject({ type: v.literal("company-id"), value: v.string() }),
    ),
  }),
  v.strictObject({
    type: v.literal("person"),
    firstName: v.string(),
    lastName: v.string(),
    birthDate: v.string(),
  }),
]);

const czInsolvencyFindingProjection = v.strictObject({
  fileNumber: v.string(),
  court: v.nullable(v.string()),
  phase: v.picklist(CZ_INSOLVENCY_PHASES),
  stateCode: v.nullable(v.string()),
  matchedBy: v.picklist(CZ_INSOLVENCY_MATCH_BASES),
  debtor: v.strictObject({
    name: v.nullable(v.string()),
    firstName: v.nullable(v.string()),
    companyId: v.nullable(v.string()),
    birthDate: v.nullable(v.string()),
    address: v.nullable(v.string()),
  }),
  insolvencyDeclaredOn: v.nullable(v.string()),
  insolvencyEndedOn: v.nullable(v.string()),
  // The register's public page for the proceeding.
  url: v.nullable(publicUrl()),
});

const czVatFindingProjection = v.strictObject({
  type: v.picklist(CZ_VAT_FINDING_TYPES),
  publishedOn: v.nullable(v.string()),
});

// What the VAT register holds beyond the reliability answer.
const czVatPayerRecordProjection = v.strictObject({
  subjectType: v.picklist(CZ_VAT_SUBJECT_TYPES),
  name: v.nullable(v.string()),
  address: v.nullable(v.string()),
  taxOfficeCode: v.nullable(v.string()),
  publishedAccounts: v.array(
    v.strictObject({
      account: v.string(),
      publishedOn: v.string(),
      withdrawnOn: v.nullable(v.string()),
    }),
  ),
});

const skVatRecordProjection = v.strictObject({
  type: v.literal("vat"),
  registrationType: v.string(),
  registeredOn: v.nullable(v.string()),
  payerSince: v.nullable(v.string()),
});
const skTaxReliabilityProjection = v.strictObject({
  type: v.literal("reliability"),
  grade: v.string(),
});
const skVatCancellationProjection = v.strictObject({
  type: v.literal("vat-cancellation"),
  publishedOn: v.nullable(v.string()),
  groundsYear: v.nullable(v.string()),
});
const skTaxArrearsProjection = v.strictObject({
  type: v.literal("arrears"),
  amountEur: v.string(),
});
const skTaxRecordProjection = v.optional(
  v.nullable(v.union([skVatRecordProjection, skTaxReliabilityProjection])),
);
const plVatStatusRecordProjection = v.strictObject({
  publisherRequestId: v.string(),
  requestedDate: v.string(),
  vatStatus: v.picklist(PL_VAT_STATUSES),
});

const entityCheckOutcomeEntries = {
  kind: v.picklist([...ENTITY_CHECK_KINDS, ...SK_TAX_CHECK_KINDS]),
  source: entityCheckSourceProjection,
  subject: entityCheckSubjectProjection,
};

const sanctionsDateOfBirthProjection = v.variant("precision", [
  v.strictObject({ precision: v.literal("year"), year: v.number() }),
  v.strictObject({
    precision: v.literal("month"),
    year: v.number(),
    month: v.number(),
  }),
  v.strictObject({
    precision: v.literal("day"),
    year: v.number(),
    month: v.number(),
    day: v.number(),
  }),
]);

// The subject as screened: the name used, and where it came from.
const sanctionsCheckedSubjectProjection = v.variant("type", [
  v.strictObject({
    type: v.literal("organization"),
    name: v.string(),
    identifiers: v.array(v.string()),
    resolvedFrom: v.nullable(
      v.strictObject({
        type: v.literal("company-id"),
        value: v.string(),
        country: v.picklist(SANCTIONS_COMPANY_ID_COUNTRIES),
        registry: v.picklist(SANCTIONS_COMPANY_REGISTRIES),
      }),
    ),
  }),
  v.strictObject({
    type: v.literal("person"),
    name: v.string(),
    dateOfBirth: v.nullable(sanctionsDateOfBirthProjection),
    nationalityCodes: v.array(v.string()),
  }),
  // A company ID whose name the register could not give; nothing screened.
  v.strictObject({
    type: v.literal("company-id"),
    value: v.string(),
    country: v.picklist(SANCTIONS_COMPANY_ID_COUNTRIES),
  }),
]);

const sanctionsPossibleMatchProjection = v.strictObject({
  sourceEntryId: passthroughId(),
  editionId: passthroughId(),
  score: v.number(),
  source_url: publicUrl(),
  name: v.nullable(v.string()),
  referenceNumber: v.nullable(v.string()),
  entityType: v.picklist(SANCTIONS_ENTITY_TYPES),
  programme: v.nullable(v.string()),
  listedOn: v.nullable(v.string()),
  evidence: v.strictObject({
    nameScore: v.number(),
    matchedName: v.nullable(v.string()),
    birthDate: v.picklist(SANCTIONS_FIELD_COMPARISONS),
    nationality: v.picklist(SANCTIONS_FIELD_COMPARISONS),
    entityType: v.picklist(SANCTIONS_FIELD_COMPARISONS),
    identifier: v.picklist(SANCTIONS_FIELD_COMPARISONS),
    conflicts: v.array(v.picklist(SANCTIONS_IDENTITY_FIELDS)),
  }),
});

// A newer edition the refresh fetched and held back for review; the list
// still answers from the edition it had.
const sanctionsPendingUpdateProjection = v.strictObject({
  code: v.picklist(SANCTIONS_PENDING_UPDATE_CODES),
  heldAt: v.string(),
  previousCount: v.nullable(v.number()),
  nextCount: v.nullable(v.number()),
});

// One list's answer. Flattened over its status: a clear or possible-match
// list names the edition it screened; an unavailable one names its reason
// and, when one is on file, the edition it did not use.
const sanctionsListOutcomeProjection = v.strictObject({
  source: v.picklist(SANCTIONS_SOURCE_IDS),
  // The issuing country's code, or EU or UN. A plain string keeps the output
  // schema within its budget; the service types it closed.
  issuer: v.string(),
  classification: v.picklist(SANCTIONS_CLASSIFICATIONS),
  status: v.picklist(SANCTIONS_SCREENING_STATUSES),
  reason: v.nullable(v.picklist(SANCTIONS_UNAVAILABLE_REASONS)),
  // Which edition these fields name depends on the list's status: the
  // screened one when it answered, the latest on file (not screened) when
  // unavailable. The tool description says so; the output schema has no room.
  editionId: v.nullable(passthroughId()),
  publishedAt: v.nullable(v.string()),
  verifiedAt: v.nullable(v.string()),
  // A newer edition held back for review; the list still screens the
  // edition above.
  pendingUpdate: v.nullable(sanctionsPendingUpdateProjection),
  totalMatches: v.number(),
  truncated: v.boolean(),
  possibleMatches: v.array(sanctionsPossibleMatchProjection),
});

const sanctionsCheckProjection = v.strictObject({
  kind: v.literal("sanctions"),
  status: v.picklist(SANCTIONS_SCREENING_STATUSES),
  subject: sanctionsCheckedSubjectProjection,
  checkedAt: v.string(),
  cutoff: v.number(),
  lists: v.array(sanctionsListOutcomeProjection),
  coverageNote: v.optional(v.string()),
});

/**
 * check_counterparty. Source of truth: `runEntityCheckShared`'s
 * `CounterpartyCheckResult` union, forwarded verbatim by
 * `handleCheckCounterpartyTool` (`matter-tools.ts`): one register outcome, or
 * the sanctions check's per-list outcomes. Public-register and public-list
 * data about the screened subject.
 */
export const CHECK_COUNTERPARTY_PROJECTION = v.variant("status", [
  projectionBranch(
    v.strictObject({
      status: v.literal("clear"),
      ...entityCheckOutcomeEntries,
      checkedAt: v.string(),
      sourceDataAsOf: v.nullable(v.string()),
      record: v.nullable(czVatPayerRecordProjection),
      skTaxRecord: skTaxRecordProjection,
      vatRegistration: v.optional(plVatStatusRecordProjection),
    }),
  ),
  projectionBranch(
    v.strictObject({
      status: v.literal("found"),
      ...entityCheckOutcomeEntries,
      checkedAt: v.string(),
      sourceDataAsOf: v.nullable(v.string()),
      findings: v.array(
        v.union([
          czInsolvencyFindingProjection,
          czVatFindingProjection,
          skTaxReliabilityProjection,
          skVatCancellationProjection,
          skTaxArrearsProjection,
        ]),
      ),
      totalMatches: v.number(),
      record: v.nullable(czVatPayerRecordProjection),
      skTaxRecord: skTaxRecordProjection,
    }),
  ),
  projectionBranch(
    v.strictObject({
      status: v.literal("not-registered"),
      ...entityCheckOutcomeEntries,
      checkedAt: v.string(),
      sourceDataAsOf: v.nullable(v.string()),
      vatRegistration: v.optional(plVatStatusRecordProjection),
    }),
  ),
  projectionBranch(
    v.strictObject({
      status: v.literal("unavailable"),
      ...entityCheckOutcomeEntries,
      checkedAt: v.string(),
      reason: v.picklist(ENTITY_CHECK_UNAVAILABLE_REASONS),
      detail: v.nullable(v.string()),
    }),
  ),
  projectionBranch(
    v.strictObject({
      status: v.literal("not-covered"),
      ...entityCheckOutcomeEntries,
      reason: v.picklist(ENTITY_CHECK_NOT_COVERED_REASONS),
      supportedSubjectTypes: v.array(v.picklist(ENTITY_CHECK_SUBJECT_TYPES)),
    }),
  ),
  // Shares status values with the register outcomes above; `kind` tells the
  // two apart, and each strict branch refuses the other's fields.
  projectionBranch(sanctionsCheckProjection),
]);

const TEMPLATE_WARNINGS_PROJECTION = v.array(
  v.strictObject({
    // Tied to the producer's catalog: a code the warning module does not
    // declare fails this schema's strict parse instead of reaching the model.
    code: v.picklist(TEMPLATE_WARNING_CODES),
    path: v.optional(v.string()),
    message: v.string(),
    hint: v.string(),
  }),
);

/**
 * Who fills a template field, as one discriminated union: the same shape
 * `configure_template_fields` accepts, so a described field round-trips. A
 * binding branch names no record id, only the selector and the field key; a
 * lookup branch names the registry and its rendering templates. The branches
 * are flattened into one object here because a projection describes the wire
 * payload, not the runtime validator that already refused every other
 * combination.
 */
const TEMPLATE_FIELD_SOURCE_PROJECTION = v.strictObject({
  type: v.string(),
  field: v.optional(v.string()),
  role: v.optional(v.string()),
  ref: v.optional(v.string()),
  prompt: v.optional(v.string()),
  adapt: v.optional(v.boolean()),
  sees_document: v.optional(v.boolean()),
  registry: v.optional(v.string()),
  formats: v.optional(
    v.array(v.strictObject({ key: v.string(), template: v.string() })),
  ),
  expression: v.optional(v.string()),
});

/**
 * The describe shape (`DescribeTemplateResult` success variant,
 * `lib/templates/template-fill-service.ts`) served by list_templates' detail
 * mode and echoed by configure_template_fields. Field paths, input
 * types, options, and condition/formula expressions are structural
 * org-authored data; no ids anywhere.
 */
export const TEMPLATE_DESCRIBE_PROJECTION = v.strictObject({
  name: v.string(),
  fields: v.array(
    v.strictObject({
      path: v.string(),
      visible_when: v.nullable(v.string()),
      label: v.optional(v.string()),
      input_type: v.string(),
      required: v.boolean(),
      hint: v.optional(v.string()),
      options: v.optional(v.array(v.string())),
      validation: v.optional(
        v.strictObject({
          required: v.optional(v.boolean()),
          min_length: v.optional(v.number()),
          max_length: v.optional(v.number()),
          min: v.optional(v.number()),
          max: v.optional(v.number()),
          pattern: v.optional(v.string()),
          min_items: v.optional(v.number()),
          max_items: v.optional(v.number()),
        }),
      ),
      source: TEMPLATE_FIELD_SOURCE_PROJECTION,
      options_from: v.optional(v.string()),
      date_format: v.optional(
        v.strictObject({ locale: v.string(), style: v.string() }),
      ),
    }),
  ),
  // Every `{% if %}` block the document carries, by the field path governing
  // it and how that path is answered: `asked` (the person), `rule` (an
  // expression, named the way a configure entry names it so a caller can edit
  // it and send it straight back) or `ai` (the instructions the model decides
  // on). Org-authored structure, like the field paths above.
  conditions: v.array(
    v.variant("kind", [
      projectionBranch(
        v.strictObject({ path: v.string(), kind: v.literal("asked") }),
      ),
      projectionBranch(
        v.strictObject({
          path: v.string(),
          kind: v.literal("rule"),
          condition: v.string(),
        }),
      ),
      projectionBranch(
        v.strictObject({
          path: v.string(),
          kind: v.literal("ai"),
          prompt: v.string(),
        }),
      ),
    ]),
  ),
  computed: v.array(v.strictObject({ path: v.string(), formula: v.string() })),
  // Every {% for %} loop over object items: `path` belongs in `values` as an
  // array of objects (one per `itemFieldPaths` entry), not a flat dotted key.
  // Manifest field entries for the loop's own contents still appear in
  // `fields` above; this is only the array-shape annotation `fields` cannot
  // carry on its own.
  arrays: v.array(
    v.strictObject({
      path: v.string(),
      itemFieldPaths: v.array(v.string()),
      itemAliases: v.array(v.string()),
    }),
  ),
  // Authoring warnings about the DOCX markers: a closed code, the marker or
  // field path it names, and fixed guidance text. Structural, like the field
  // paths above; no document prose is echoed.
  warnings: TEMPLATE_WARNINGS_PROJECTION,
  // The `configure_template_fields` call to make next, spelled exactly as
  // that tool accepts it: an org template handle plus one entry per
  // configurable path. Nothing here is new data, only the field paths above
  // and the loop item paths `arrays` names, arranged as the next call.
  configure: v.strictObject({
    template_id: passthroughId(),
    fields: v.array(
      v.strictObject({
        path: v.string(),
        input_type: v.optional(v.string()),
        source: TEMPLATE_FIELD_SOURCE_PROJECTION,
      }),
    ),
  }),
});

/**
 * list_templates. Source of truth: `handleListTemplatesTool` +
 * `describeTemplateDetail` (`template-tools.ts`). Template ids are org
 * template handles; detail mode's describe payload carries no id fields at
 * all.
 */
export const LIST_TEMPLATES_PROJECTION = v.strictObject({
  templates: v.array(
    v.strictObject({
      id: passthroughId(),
      updatedAt: v.string(),
      name: v.string(),
      fieldCount: v.number(),
      tags: v.nullable(v.array(v.string())),
      whenToUse: v.nullable(v.string()),
      whenNotToUse: v.nullable(v.string()),
      // On the one template of a full read: its field configuration.
      detail: v.optional(TEMPLATE_DESCRIBE_PROJECTION),
    }),
  ),
  // Opaque full-precision creation time and template id, base64url-encoded.
  nextCursor: v.nullable(passthroughId()),
});

// --- Write-tool projections ---------------------------------------------------
// Write payloads are small acks and ids; each schema below mirrors the
// handler's `toolDataResult(...)` construction branch by branch. Input-param ref
// kinds were verified against each tool's actual `inputSchema` in
// `apps/api/src/mcp/*-tools.ts`. Params that carry no chat ref kind (task
// ids, user ids, template/clause/category/playbook ids, time-entry/version/
// link ids, plain fields) are passed to the handler verbatim and are
// documented per entry. The four mediated kinds are exactly the ones the chat
// ref registry mints: matter, entity, contact, property.

/** save_matter: create returns `{ matterId }`; update adds `updated: true`. */
export const SAVE_MATTER_PROJECTION = v.strictObject({
  matterId: chatRef("matter"),
  updated: v.optional(v.literal(true)),
});

export const DELETED_TRUE_PROJECTION = v.strictObject({
  deleted: v.literal(true),
});

/**
 * Where a reader's mark sits: the block anchor the document text prints and
 * the words there. Annotation ids are org-scoped handles, not chat refs.
 */
const readerAnnotationPassageProjection = v.strictObject({
  anchor: v.string(),
  quote: v.string(),
});

/**
 * A listed mark's passage in the document's current text: placed at the
 * anchor where its quote now is, or orphaned when the text no longer has its
 * words in one place it can be told by.
 */
const listedReaderAnnotationPassageProjection = v.variant("placement", [
  projectionBranch(
    v.strictObject({
      placement: v.literal("placed"),
      anchor: v.string(),
      quote: v.string(),
    }),
  ),
  projectionBranch(
    v.strictObject({
      placement: v.literal("orphaned"),
      reason: v.picklist(READER_TEXT_QUOTE_ORPHAN_REASONS),
      quote: v.string(),
    }),
  ),
]);

/** list_reader_annotations: one entry per mark, its passages grouped. */
export const LIST_READER_ANNOTATIONS_PROJECTION = v.strictObject({
  annotations: v.array(
    v.strictObject({
      annotationId: passthroughId(),
      kind: v.picklist(READER_ANNOTATION_KINDS),
      color: v.nullable(v.picklist(READER_ANNOTATION_COLORS)),
      style: v.nullable(v.picklist(READER_ANNOTATION_STYLES)),
      body: v.nullable(contentText()),
      visibility: v.picklist(READER_ANNOTATION_VISIBILITIES),
      mine: v.boolean(),
      authorName: v.string(),
      createdAt: v.string(),
      updatedAt: v.string(),
      passages: v.array(listedReaderAnnotationPassageProjection),
    }),
  ),
  // On a statute's marks: their quotes are its words.
  inlineScriptWarning: statuteTextGapsProjection.inlineScriptWarning,
  nextCursor: v.nullable(v.string()),
});

/** create_reader_annotation: the mark's id and the passages as stored. */
export const CREATE_READER_ANNOTATION_PROJECTION = v.strictObject({
  annotationId: passthroughId(),
  inlineScriptWarning: statuteTextGapsProjection.inlineScriptWarning,
  passages: v.array(readerAnnotationPassageProjection),
});

export const UPDATE_READER_ANNOTATION_PROJECTION = v.strictObject({
  annotationId: passthroughId(),
  updated: v.literal(true),
});

/** save_contact: both branches return `{ contactId }`. */
export const SAVE_CONTACT_PROJECTION = v.strictObject({
  contactId: chatRef("contact"),
  updatedAt: v.string(),
});

/**
 * save_task: create returns `{ taskId }` (a new entity whose workspace is the
 * resolved `matter_id`, required on create via `ensureActiveWorkspace`);
 * update returns `{ taskId, updated: true }` echoing the input task, which
 * hydration catches first via the dehydrated-entity reuse map, so the
 * `inputParam` source only drives the create case.
 */
export const SAVE_TASK_PROJECTION = v.strictObject({
  taskId: chatEntityRef({ from: "inputParam", param: "matter_id" }),
  updated: v.optional(v.literal(true)),
});

/**
 * link_matter_contact: link returns `{ matterContactId }` (a join-row
 * handle, not a tenant ref); unlink returns `{ unlinked: true }`.
 */
export const LINK_MATTER_CONTACT_LINK_PROJECTION = v.strictObject({
  matterContactId: passthroughId(),
});

export const LINK_MATTER_CONTACT_UNLINK_PROJECTION = v.strictObject({
  unlinked: v.literal(true),
});

export const LINK_MATTER_CONTACT_PROJECTION = v.union([
  projectionBranch(LINK_MATTER_CONTACT_LINK_PROJECTION),
  projectionBranch(LINK_MATTER_CONTACT_UNLINK_PROJECTION),
]);

/**
 * save_document: create returns `{ entityId }` (a new document whose
 * workspace is the resolved `matter_id`, required on create); update returns
 * `{ updated: true }`; a delivered file saved onto `document_id` returns its
 * version.
 */
export const SAVE_DOCUMENT_CREATE_PROJECTION = v.strictObject({
  entityId: chatEntityRef({ from: "inputParam", param: "matter_id" }),
});

export const SAVE_DOCUMENT_UPDATE_PROJECTION = v.strictObject({
  updated: v.literal(true),
});

/** A delivered file saved onto `document_id` returns the version it became. */
export const SAVE_DOCUMENT_VERSION_PROJECTION = v.strictObject({
  versionId: passthroughId(),
  versionNumber: v.pipe(v.number(), v.integer(), v.minValue(1)),
});

export const SAVE_DOCUMENT_PROJECTION = v.union([
  projectionBranch(SAVE_DOCUMENT_CREATE_PROJECTION),
  projectionBranch(SAVE_DOCUMENT_UPDATE_PROJECTION),
  projectionBranch(SAVE_DOCUMENT_VERSION_PROJECTION),
]);

/** set_field_value returns `{}`. */
export const SET_FIELD_VALUE_PROJECTION = v.strictObject({});

/**
 * save_time_entry: both branches return `{ timeEntryId }` (update adds
 * `updated: true`); the time-entry id is a billing handle, not a tenant ref.
 */
export const SAVE_TIME_ENTRY_PROJECTION = v.strictObject({
  timeEntryId: passthroughId(),
  updated: v.optional(v.literal(true)),
});

/** delete_time_entry returns `{ deleted }` (a boolean from the handler). */
export const DELETE_TIME_ENTRY_PROJECTION = v.strictObject({
  deleted: v.boolean(),
});

/** save_clause: both branches return `{ clauseId }` (a library handle). */
export const SAVE_CLAUSE_PROJECTION = v.strictObject({
  clauseId: passthroughId(),
});

/**
 * save_playbook, both branches. `updatedAt` is the next save's concurrency
 * token. Each written position's `sourceId` is the handle a later call passes
 * as `source_id`, so it survives like the read's. `issues` carries the entries
 * the merge refused while the rest of the call was saved.
 */
export const SAVE_PLAYBOOK_PROJECTION = v.strictObject({
  playbookId: passthroughId(),
  updatedAt: v.string(),
  positionCount: v.number(),
  positions: v.array(
    v.strictObject({
      sourceId: passthroughId(),
      issue: v.string(),
      change: v.picklist(["added", "changed"]),
    }),
  ),
  removed: v.array(v.strictObject({ sourceId: passthroughId() })),
  issues: v.array(
    v.strictObject({
      code: v.string(),
      path: v.string(),
      message: v.string(),
      hint: v.string(),
    }),
  ),
});

/** Matched includes active and over-limit documents. Only started runs will generate new findings. */
export const RUN_PLAYBOOK_PROJECTION = v.strictObject({
  runPropertyCount: v.number(),
  documentsMatched: v.number(),
  reviewsStarted: v.number(),
  skipped: v.strictObject({
    notDocx: v.number(),
    unclassified: v.number(),
    typeMismatch: v.number(),
    activeReview: v.number(),
    overLimit: v.number(),
  }),
});

/**
 * add_matter_member returns `{ memberId }`, remove_matter_member
 * `{ removed: true, id }` (both membership-row handles, not tenant refs);
 * update_organization_settings echoes only the scalar settings it changed.
 */
export const ADD_MATTER_MEMBER_PROJECTION = v.strictObject({
  memberId: passthroughId(),
});

export const REMOVE_MATTER_MEMBER_PROJECTION = v.strictObject({
  removed: v.literal(true),
  id: passthroughId(),
});

export const UPDATE_ORGANIZATION_SETTINGS_PROJECTION = v.strictObject({
  aiInstructions: v.optional(v.string()),
  managedAIResidency: v.optional(v.picklist(MANAGED_AI_RESIDENCIES)),
  matterNumberPattern: v.optional(v.string()),
  matterNumberPadding: v.optional(v.number()),
  matterNumberingEnabled: v.optional(v.boolean()),
  notificationDetailsHidden: v.optional(v.boolean()),
  documentNamePattern: v.optional(v.nullable(v.string())),
  citationStyle: v.optional(v.nullable(v.string())),
  promptCachingEnabled: v.optional(v.boolean()),
  documentProcessingMode: v.optional(v.string()),
  memoryExtractionEnabled: v.optional(v.boolean()),
  timeMinimumUnitMinutes: v.optional(v.number()),
  timeEditWindowDays: v.optional(v.number()),
  timeLockedThroughMonth: v.optional(v.nullable(v.string())),
  timeNarrativeRequired: v.optional(v.boolean()),
  timeZone: v.optional(v.nullable(v.string())),
});

/**
 * set_practice_jurisdictions returns `{ practiceJurisdictions }`: country
 * codes and booleans, no id.
 */
export const SET_PRACTICE_JURISDICTIONS_PROJECTION = v.strictObject({
  practiceJurisdictions: v.array(
    v.strictObject({ countryCode: v.string(), isPrimary: v.boolean() }),
  ),
});

/**
 * create_template: the template handle and field count, plus the same describe
 * shape list_templates' detail mode serves, so one call both creates the
 * template and hands back the configuration surface to edit.
 */
export const CREATE_TEMPLATE_PROJECTION = v.strictObject({
  templateId: passthroughId(),
  // The manifest field count, the same number list_templates reports per
  // template. `fields[]` below is the fillable subset: a formula or condition
  // field is a rule, reported under `computed`/`conditions`, so the two
  // numbers differ for a template that declares any.
  fieldCount: v.number(),
  ...TEMPLATE_DESCRIBE_PROJECTION.entries,
});

const count = () => v.pipe(v.number(), v.integer());

/**
 * Reformatting returns the template used and the formatting
 * note. Block ids are the engine's paragraph handles (`p12`), not tenant ids;
 * `text` quotes the document, so a UUID inside it is masked, not dropped.
 */
const reformatDetailsEntries = {
  ...fileDeliveryOutputAliases.fileName.entries,
  template: v.strictObject({
    templateId: passthroughId(),
    name: v.string(),
    selection: v.picklist(["given", "automatic"]),
  }),
  note: v.strictObject({
    numbering: v.picklist(REFORMAT_NUMBERING_MODES),
    counts: v.strictObject({
      paragraphsPlaced: count(),
      paragraphsOmitted: count(),
      paragraphsNumbered: count(),
      labelsWrittenAsText: count(),
      referencesLinked: count(),
      referencesKeptAsText: count(),
      referencesHighlighted: count(),
      footnotes: count(),
      endnotes: count(),
      fieldsFrozen: count(),
      fillerLeft: count(),
      commentsDropped: count(),
      sectionBreaksDropped: count(),
      repairs: count(),
    }),
    pages: v.strictObject({
      source: v.nullable(count()),
      output: v.nullable(count()),
    }),
    items: v.array(
      v.strictObject({
        kind: v.picklist(REFORMAT_NOTE_ITEM_KINDS),
        blockId: v.optional(v.string()),
        reason: v.optional(v.string()),
        text: v.optional(contentText()),
        targetBlockId: v.optional(v.string()),
        count: v.optional(count()),
        highlighted: v.optional(v.boolean()),
      }),
    ),
    itemsOmitted: count(),
    templateHealth: v.array(
      v.strictObject({
        kind: v.picklist(REFORMAT_TEMPLATE_HEALTH_KINDS),
        styleId: v.optional(v.string()),
        level: v.optional(count()),
        reason: v.optional(v.string()),
      }),
    ),
    roleQuestions: v.optional(
      v.array(
        v.strictObject({
          blockId: v.string(),
          text: v.optional(contentText()),
          options: v.array(v.picklist(REFORMAT_PARAGRAPH_ROLES)),
        }),
      ),
    ),
    roleQuestionsOmitted: v.optional(count()),
  }),
};

export const REFORMAT_INTO_TEMPLATE_PROJECTION = v.strictObject({
  documentId: chatEntityRef({
    from: "inputEntityWorkspace",
    param: "document_id",
  }),
  versionId: passthroughId(),
  ...reformatDetailsEntries,
});

const [
  availableFileText,
  noFileTextLayer,
  unsupportedFileText,
  oversizedFileText,
  unrequestedFileText,
  failedFileText,
  invalidFileTextCursor,
  deferredFileText,
] = fileDeliveryTextSchema.options;
const READ_FILE_DELIVERY_TEXT_BRANCHES = [
  projectionBranch(
    v.strictObject({
      ...availableFileText.entries,
      content: contentText(),
    }),
  ),
  projectionBranch(v.strictObject(noFileTextLayer.entries)),
  projectionBranch(v.strictObject(unsupportedFileText.entries)),
  projectionBranch(v.strictObject(oversizedFileText.entries)),
  projectionBranch(v.strictObject(unrequestedFileText.entries)),
  projectionBranch(v.strictObject(failedFileText.entries)),
  projectionBranch(v.strictObject(invalidFileTextCursor.entries)),
] as const;

// read_file_delivery_text answers a busy read with the retryable admission
// error, so only inline text on a delivery can say it is not read yet.
const CHAT_FILE_DELIVERY_TEXT_PROJECTION = v.variant("status", [
  ...READ_FILE_DELIVERY_TEXT_BRANCHES,
  projectionBranch(v.strictObject(deferredFileText.entries)),
]);

export const READ_FILE_DELIVERY_TEXT_PROJECTION = v.strictObject({
  text: v.variant("status", READ_FILE_DELIVERY_TEXT_BRANCHES),
});

const CHAT_FILE_DELIVERY_PROJECTION = v.strictObject({
  ...fileDeliverySchema.entries,
  fileName: contentText(),
  text: v.optional(CHAT_FILE_DELIVERY_TEXT_PROJECTION),
});

export const REFORMAT_INTO_TEMPLATE_DOWNLOAD_PROJECTION = v.strictObject({
  download: CHAT_FILE_DELIVERY_PROJECTION,
  ...reformatDetailsEntries,
});

/**
 * configure_template_fields echoes the describe shape, so the agent sees
 * exactly what is now configured, plus one entry per configuration it could
 * not apply. Issue text is generated from the field paths the org authored
 * and fixed guidance; no document prose travels in it.
 */
export const CONFIGURE_TEMPLATE_FIELDS_PROJECTION = v.strictObject({
  ...TEMPLATE_DESCRIBE_PROJECTION.entries,
  issues: v.array(
    v.strictObject({
      path: v.string(),
      index: v.number(),
      message: v.string(),
      hint: v.string(),
    }),
  ),
});
