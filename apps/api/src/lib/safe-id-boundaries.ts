// parser-output-unchanged: shared SHA-256 ownership preserves derived ID bytes and UUID layout (sha256-storage-parity.test.ts compares each migrated boundary with the Node digest); search-history ID branding serves cursor pagination only; reader answer ID branding serves stored answers only.
// parser-output-unchanged: conflict check ID branding serves cursor pagination only.
// parser-output-unchanged: chat subagent run ID branding serves chat continuations only.
import { AUTH_PROVIDER_ID_PATTERN } from "@stll/api-contract/safe-id";
import { sha256Hex as hashSha256Hex } from "@stll/sha256/bun";
import { isUuid } from "@stll/uuid-codec";

import { toSafeId } from "@/api/lib/branded-types";
import type {
  AuthProviderIdType,
  SafeId,
  SafeIdType,
} from "@/api/lib/branded-types";

type ActorSessionIdentityInput = {
  organizationId: string;
  userId: string;
};

type WorkflowActorKeyInput = {
  organizationId: string;
  workspaceId: string;
};

export const brandActorSessionIdentity = ({
  organizationId,
  userId,
}: ActorSessionIdentityInput): {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
} => ({
  organizationId: toSafeId<"organization">(organizationId),
  userId: toSafeId<"user">(userId),
});

export const brandPersistedWorkspaceId = (
  workspaceId: string,
): SafeId<"workspace"> => toSafeId<"workspace">(workspaceId);

/** Multi-matter desktop requests validate UUIDs before scoped authorization. */
export const brandValidatedWorkspaceId = (
  value: string,
): SafeId<"workspace"> | null =>
  isUuid(value) ? toSafeId<"workspace">(value) : null;

// parser-output-unchanged: Agent-skill ID validation is unused by legal parsers and cannot alter their output.
export const parsePersistedAgentSkillId = (
  id: string,
): SafeId<"agentSkill"> | null =>
  isUuid(id) ? toSafeId<"agentSkill">(id) : null;

export const brandPersistedSavedTimeNarrativeId = (
  id: string,
): SafeId<"savedTimeNarrative"> => toSafeId<"savedTimeNarrative">(id);

export const brandPersistedSoftLawDocumentId = (
  id: string,
): SafeId<"softLawDocument"> => toSafeId<"softLawDocument">(id);

export const brandPersistedLegalReaderAnswerId = (
  id: string,
): SafeId<"legalReaderAnswer"> => toSafeId<"legalReaderAnswer">(id);

export const brandPersistedTemplateId = (
  templateId: string,
): SafeId<"template"> => toSafeId<"template">(templateId);

export const brandPersistedStyleSetId = (
  styleSetId: string,
): SafeId<"styleSet"> => toSafeId<"styleSet">(styleSetId);

export const brandPersistedSellerProfileId = (
  sellerProfileId: string,
): SafeId<"sellerProfile"> => toSafeId<"sellerProfile">(sellerProfileId);

export const brandPersistedSettlementAccountId = (
  settlementAccountId: string,
): SafeId<"settlementAccount"> =>
  toSafeId<"settlementAccount">(settlementAccountId);

/** A send id read back from the invoice link lookup. */
export const brandPersistedInvoiceSendId = (
  id: string,
): SafeId<"invoiceSend"> => toSafeId<"invoiceSend">(id);

export const brandPersistedVatRateId = (id: string): SafeId<"vatRate"> =>
  toSafeId<"vatRate">(id);

export const brandPersistedNumberSeriesId = (
  numberSeriesId: string,
): SafeId<"numberSeries"> => toSafeId<"numberSeries">(numberSeriesId);

export const brandPersistedAiMemoryId = (
  aiMemoryId: string,
): SafeId<"aiMemory"> => toSafeId<"aiMemory">(aiMemoryId);

/**
 * A property id derived from a stable seed rather than minted: the same seed
 * always yields the same id, which is what lets a prompt built from these ids
 * repeat byte-for-byte. Shaped like a UUID so every consumer of property ids
 * treats it as one.
 */
export const brandDerivedPropertyId = (seed: string): SafeId<"property"> => {
  const digest = hashSha256Hex(seed);
  return toSafeId<"property">(
    `${digest.slice(0, 8)}-${digest.slice(8, 12)}-${digest.slice(12, 16)}-${digest.slice(16, 20)}-${digest.slice(20, 32)}`,
  );
};

/**
 * An id derived from a stable seed for server-authored sample data: the same
 * seed always yields the same id, so a rerun of the seeder finds what an
 * earlier run wrote. Shaped like a name-based UUID.
 */
export const brandDerivedSampleId = <T extends SafeIdType>(
  seed: string,
): SafeId<T> => {
  const hex = hashSha256Hex(seed);
  const raw = `${hex.slice(0, 12)}5${hex.slice(13, 16)}8${hex.slice(17, 32)}`;
  return toSafeId<T>(
    `${raw.slice(0, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}-${raw.slice(16, 20)}-${raw.slice(20, 32)}`,
  );
};

export const brandPersistedEntityId = (entityId: string): SafeId<"entity"> =>
  toSafeId<"entity">(entityId);

export const brandPersistedReportExportId = (
  reportExportId: string,
): SafeId<"reportExport"> => toSafeId<"reportExport">(reportExportId);

// parser-output-unchanged: Adds the data export id brander; no parser calls it.
export const brandPersistedDataExportId = (
  dataExportId: string,
): SafeId<"dataExport"> => toSafeId<"dataExport">(dataExportId);

export const brandPersistedFieldId = (fieldId: string): SafeId<"field"> =>
  toSafeId<"field">(fieldId);

export const brandPersistedPendingUploadId = (
  pendingUploadId: string,
): SafeId<"pendingUpload"> => toSafeId<"pendingUpload">(pendingUploadId);

export const brandPersistedFileComparisonUploadId = (
  fileComparisonUploadId: string,
): SafeId<"fileComparisonUpload"> =>
  toSafeId<"fileComparisonUpload">(fileComparisonUploadId);

export const brandPersistedEntityVersionId = (
  entityVersionId: string,
): SafeId<"entityVersion"> => toSafeId<"entityVersion">(entityVersionId);

export const brandPersistedDocxSuggestionId = (
  docxSuggestionId: string,
): SafeId<"docxSuggestion"> => toSafeId<"docxSuggestion">(docxSuggestionId);

export const brandPersistedSharepointSyncConflictId = (
  conflictId: string,
): SafeId<"sharepointSyncConflict"> =>
  toSafeId<"sharepointSyncConflict">(conflictId);

export const brandPersistedSharepointWriteRunId = (
  runId: string,
): SafeId<"sharepointWriteRun"> => toSafeId<"sharepointWriteRun">(runId);

export const brandPersistedBilingualTranslationRunId = (
  runId: string,
): SafeId<"bilingualTranslationRun"> =>
  toSafeId<"bilingualTranslationRun">(runId);

export const brandPersistedListVerificationRunId = (
  runId: string,
): SafeId<"legalListVerificationRun"> =>
  toSafeId<"legalListVerificationRun">(runId);

export const brandPersistedSkillBlindTestId = (
  testId: string,
): SafeId<"skillBlindTest"> => toSafeId<"skillBlindTest">(testId);

/** A book id read back from a page cursor, checked to be a UUID. */
export const brandValidatedLibraryWorkCursorId = (
  workId: string,
): SafeId<"libraryWork"> => toSafeId<"libraryWork">(workId);

/** An edition id read from the edition's own row, or checked to be a UUID. */
export const brandPersistedLibraryEditionId = (
  editionId: string,
): SafeId<"libraryEdition"> => toSafeId<"libraryEdition">(editionId);

/** A section id a tool was called with, checked to be a UUID. */
export const brandPersistedLibrarySectionId = (
  sectionId: string,
): SafeId<"librarySection"> => toSafeId<"librarySection">(sectionId);

export const brandPersistedDocumentReviewRunId = (
  runId: string,
): SafeId<"documentReviewRun"> => toSafeId<"documentReviewRun">(runId);

export const brandPersistedDocumentReviewReferencePassageId = (
  passageId: string,
): SafeId<"documentReviewReferencePassage"> =>
  toSafeId<"documentReviewReferencePassage">(passageId);

export const brandPersistedDocumentTranslationRunId = (
  runId: string,
): SafeId<"documentTranslationRun"> =>
  toSafeId<"documentTranslationRun">(runId);

export const brandPersistedRecordingTranscriptionRunId = (
  runId: string,
): SafeId<"recordingTranscriptionRun"> =>
  toSafeId<"recordingTranscriptionRun">(runId);

export const brandPersistedLegalListId = (
  listId: string,
): SafeId<"legalList"> => toSafeId<"legalList">(listId);

export const brandPersistedLegalListSectionId = (
  sectionId: string,
): SafeId<"legalListSection"> => toSafeId<"legalListSection">(sectionId);

export const brandPersistedLegalListGenerationRunId = (
  runId: string,
): SafeId<"legalListGenerationRun"> =>
  toSafeId<"legalListGenerationRun">(runId);

export const brandPersistedLegalListItemSourceId = (
  sourceId: string,
): SafeId<"legalListItemSource"> => toSafeId<"legalListItemSource">(sourceId);

export const brandPersistedLegalListGenerationCandidateId = (
  candidateId: string,
): SafeId<"legalListGenerationCandidate"> =>
  toSafeId<"legalListGenerationCandidate">(candidateId);

export const brandPersistedPropertyId = (
  propertyId: string,
): SafeId<"property"> => toSafeId<"property">(propertyId);

/** A client-supplied property id; property ids are UUIDs, anything else is no property. */
export const brandValidatedPropertyId = (
  propertyId: string,
): SafeId<"property"> | null =>
  isUuid(propertyId) ? toSafeId<"property">(propertyId) : null;

export const brandPersistedPlaybookDefinitionId = (
  playbookDefinitionId: string,
): SafeId<"playbookDefinition"> =>
  toSafeId<"playbookDefinition">(playbookDefinitionId);

export const brandPersistedFlowRunId = (flowRunId: string): SafeId<"flowRun"> =>
  toSafeId<"flowRun">(flowRunId);

export const brandPersistedExtractionRunId = (
  extractionRunId: string,
): SafeId<"extractionRun"> => toSafeId<"extractionRun">(extractionRunId);

export const brandPersistedUserFileId = (
  userFileId: string,
): SafeId<"userFile"> => toSafeId<"userFile">(userFileId);

export const brandPersistedDesktopEditSessionId = (
  desktopEditSessionId: string,
): SafeId<"desktopEditSession"> =>
  toSafeId<"desktopEditSession">(desktopEditSessionId);

export const brandPersistedChatThreadId = (
  chatThreadId: string,
): SafeId<"chatThread"> => toSafeId<"chatThread">(chatThreadId);

export const brandPersistedChatTurnId = (
  chatTurnId: string,
): SafeId<"chatTurn"> => toSafeId<"chatTurn">(chatTurnId);

export const brandPersistedChatThreadCompactionId = (
  chatThreadCompactionId: string,
): SafeId<"chatThreadCompaction"> =>
  toSafeId<"chatThreadCompaction">(chatThreadCompactionId);

export const brandPersistedChatSubagentRunId = (
  value: string,
): SafeId<"chatSubagentRun"> => toSafeId<"chatSubagentRun">(value);

export const brandPersistedChatMessageId = (
  chatMessageId: string,
): SafeId<"chatMessage"> => toSafeId<"chatMessage">(chatMessageId);

/**
 * A run a `spawn_subagents` continuation names: its input schema admits only
 * a UUID, and claiming the run checks that the caller owns it in this chat.
 */
export const brandRequestedChatSubagentRunId = (
  chatSubagentRunId: string,
): SafeId<"chatSubagentRun"> => toSafeId<"chatSubagentRun">(chatSubagentRunId);

export const brandPersistedCaseLawDecisionId = (
  caseLawDecisionId: string,
): SafeId<"caseLawDecision"> => toSafeId<"caseLawDecision">(caseLawDecisionId);

export const brandPersistedLegalReaderAnnotationId = (
  legalReaderAnnotationId: string,
): SafeId<"legalReaderAnnotation"> =>
  toSafeId<"legalReaderAnnotation">(legalReaderAnnotationId);

export const brandPersistedLegalListClaimReviewEventId = (
  legalListClaimReviewEventId: string,
): SafeId<"legalListClaimReviewEvent"> =>
  toSafeId<"legalListClaimReviewEvent">(legalListClaimReviewEventId);

export const brandPersistedCaseLawCitationId = (
  caseLawCitationId: string,
): SafeId<"caseLawCitation"> => toSafeId<"caseLawCitation">(caseLawCitationId);

export const brandPersistedCaseLawSourceId = (
  caseLawSourceId: string,
): SafeId<"caseLawSource"> => toSafeId<"caseLawSource">(caseLawSourceId);

export const brandPersistedCaseLawWithdrawalHoldId = (
  holdId: string,
): SafeId<"caseLawWithdrawalHold"> => toSafeId<"caseLawWithdrawalHold">(holdId);

export const brandPersistedLegislationDocumentId = (
  legislationDocumentId: string,
): SafeId<"legislationDocument"> =>
  toSafeId<"legislationDocument">(legislationDocumentId);

export const brandPersistedLegislationMatterLinkId = (
  legislationMatterLinkId: string,
): SafeId<"legislationMatterLink"> =>
  toSafeId<"legislationMatterLink">(legislationMatterLinkId);

/** A legislation source id an operator typed, or null when it is no UUID. */
export const brandValidatedLegislationSourceId = (
  sourceId: string,
): SafeId<"legislationSource"> | null =>
  isUuid(sourceId) ? toSafeId<"legislationSource">(sourceId) : null;

export const brandValidatedCorpusIndexProjectionIntentId = (
  intentId: string,
): SafeId<"corpusIndexProjectionIntent"> | null =>
  isUuid(intentId) ? toSafeId<"corpusIndexProjectionIntent">(intentId) : null;

export const brandPersistedContactId = (contactId: string): SafeId<"contact"> =>
  toSafeId<"contact">(contactId);

export const brandPersistedContactExtractionUploadId = (
  uploadId: string,
): SafeId<"contactExtractionUpload"> =>
  toSafeId<"contactExtractionUpload">(uploadId);

export const brandPersistedWorkspaceContactId = (
  workspaceContactId: string,
): SafeId<"workspaceContact"> =>
  toSafeId<"workspaceContact">(workspaceContactId);

export const brandPersistedEntityLinkId = (
  entityLinkId: string,
): SafeId<"entityLink"> => toSafeId<"entityLink">(entityLinkId);

export const brandPersistedAuditLogId = (
  auditLogId: string,
): SafeId<"auditLog"> => toSafeId<"auditLog">(auditLogId);

export const brandValidatedCorrespondenceCursorId = (
  correspondenceId: string,
): SafeId<"correspondence"> => toSafeId<"correspondence">(correspondenceId);

export const brandValidatedAllowedSenderCursorId = (
  allowedSenderId: string,
): SafeId<"correspondenceAllowedSender"> =>
  toSafeId<"correspondenceAllowedSender">(allowedSenderId);

export const brandPersistedAgentSkillId = (
  agentSkillId: string,
): SafeId<"agentSkill"> => toSafeId<"agentSkill">(agentSkillId);

export const brandPersistedAgentSkillCommentId = (
  commentId: string,
): SafeId<"agentSkillComment"> => toSafeId<"agentSkillComment">(commentId);

export const brandPersistedBillingCodeId = (
  billingCodeId: string,
): SafeId<"billingCode"> => toSafeId<"billingCode">(billingCodeId);

export const brandPersistedClauseId = (clauseId: string): SafeId<"clause"> =>
  toSafeId<"clause">(clauseId);

export const brandPersistedClauseCategoryId = (
  clauseCategoryId: string,
): SafeId<"clauseCategory"> => toSafeId<"clauseCategory">(clauseCategoryId);

export const brandPersistedClauseVersionId = (
  clauseVersionId: string,
): SafeId<"clauseVersion"> => toSafeId<"clauseVersion">(clauseVersionId);

export const brandPersistedExpenseId = (expenseId: string): SafeId<"expense"> =>
  toSafeId<"expense">(expenseId);

export const brandPersistedInvoiceId = (invoiceId: string): SafeId<"invoice"> =>
  toSafeId<"invoice">(invoiceId);

export const brandPersistedRateEntryId = (
  rateEntryId: string,
): SafeId<"rateEntry"> => toSafeId<"rateEntry">(rateEntryId);

export const brandPersistedRateTableId = (
  rateTableId: string,
): SafeId<"rateTable"> => toSafeId<"rateTable">(rateTableId);

export const brandPersistedSavedSearchId = (
  savedSearchId: string,
): SafeId<"savedSearch"> => toSafeId<"savedSearch">(savedSearchId);

export const brandPersistedConflictCheckId = (
  conflictCheckId: string,
): SafeId<"conflictCheck"> => toSafeId<"conflictCheck">(conflictCheckId);

export const brandPersistedSearchHistoryEntryId = (
  entryId: string,
): SafeId<"searchHistoryEntry"> => toSafeId<"searchHistoryEntry">(entryId);

export const brandPersistedTemplateLookupFormatId = (
  formatId: string,
): SafeId<"templateLookupFormat"> => toSafeId<"templateLookupFormat">(formatId);

export const brandPersistedTimeEntryId = (
  timeEntryId: string,
): SafeId<"timeEntry"> => toSafeId<"timeEntry">(timeEntryId);

export const brandPersistedUserId = (userId: string): SafeId<"user"> =>
  toSafeId<"user">(userId);

export const brandNullablePersistedUserId = (
  userId: string | null,
): SafeId<"user"> | null =>
  userId === null ? null : brandPersistedUserId(userId);

export const brandPersistedOrganizationId = (
  organizationId: string,
): SafeId<"organization"> => toSafeId<"organization">(organizationId);

/**
 * Validate an auth-provider id received from outside the database (webhook
 * metadata, a dev seed, a row about to be branded) before branding it. The
 * type parameter is closed over `AuthProviderIdType`, so a UUID-only parser
 * cannot be pointed at one of these ids and this parser cannot brand a minted
 * one.
 */
export const parseAuthProviderId = <T extends AuthProviderIdType>(
  value: string,
): SafeId<T> | null =>
  AUTH_PROVIDER_ID_PATTERN.test(value) ? toSafeId<T>(value) : null;

/** Validate and brand an operator-supplied usage policy UUID. */
export const parseUsagePolicyId = (
  value: string,
): SafeId<"usagePolicy"> | null =>
  isUuid(value) ? toSafeId<"usagePolicy">(value) : null;

export const brandValidatedWorkflowActorKey = ({
  organizationId,
  workspaceId,
}: WorkflowActorKeyInput): {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
} => ({
  organizationId: toSafeId<"organization">(organizationId),
  workspaceId: toSafeId<"workspace">(workspaceId),
});

/**
 * Parse a JSON-encoded list of client-picked entity ids (multipart bodies
 * carry it as a string field) into branded ids. Returns null when the JSON
 * is not an array of UUID strings or exceeds `maxItems`. Branding only
 * asserts the format — every consumer must still scope its queries to the
 * caller's organization and accessible workspaces.
 */
export const parsePickedEntityIdsJson = (
  json: string,
  maxItems: number,
): SafeId<"entity">[] | null => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length > maxItems) {
    return null;
  }
  const ids: SafeId<"entity">[] = [];
  for (const id of parsed) {
    if (typeof id !== "string" || !isUuid(id)) {
      return null;
    }
    ids.push(toSafeId<"entity">(id));
  }
  return ids;
};

export const brandPersistedSignalId = (signalId: string): SafeId<"signal"> =>
  toSafeId<"signal">(signalId);

export const brandPersistedNotificationId = (
  notificationId: string,
): SafeId<"notification"> => toSafeId<"notification">(notificationId);

// UUIDv8 keeps a replayed drop tenant-scoped without retaining its source bytes.
export const brandDerivedCorrespondenceDropId = (
  workspaceId: SafeId<"workspace">,
  deliveryKey: string,
): SafeId<"correspondenceDropLog"> => {
  const hex = hashSha256Hex(`${workspaceId}:${deliveryKey}`);
  return toSafeId<"correspondenceDropLog">(
    `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`,
  );
};

export const brandPersistedCorrespondenceDropId = (
  id: string,
): SafeId<"correspondenceDropLog"> => toSafeId<"correspondenceDropLog">(id);

export const brandPersistedTimeTimerId = (id: string): SafeId<"timeTimer"> =>
  toSafeId<"timeTimer">(id);
