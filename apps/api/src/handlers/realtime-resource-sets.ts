import { RESOURCE_TYPE } from "@stll/api-contract";

import { CONTACT_DELETION_RESOURCE_TYPES } from "@/api/lib/resource-realtime";
import {
  noResourceSetUpdates,
  organizationResourceSetUpdates,
  userResourceSetUpdates,
  workspaceResourceSetUpdates,
} from "@/api/lib/resource-set-realtime";

// Resource sets that handler configs announce after a successful write
// (`realtime` on the config). Shared here because several handler families
// announce the same sets; the wrapper in `lib/api-handlers.ts` broadcasts them.

/** What an account keeps for itself: enrolments, site notes, approvals. */
export const personalAccountRealtimeUpdates = userResourceSetUpdates(
  RESOURCE_TYPE.USER,
);

/** The member's own reminder on a chat. */
export const chatLimitReminderRealtimeUpdates = userResourceSetUpdates(
  RESOURCE_TYPE.CHAT_THREAD,
);

/** A skill being built, which only its author opens. */
export const skillBuildRealtimeUpdates = userResourceSetUpdates(
  RESOURCE_TYPE.AGENT_SKILL,
);

export const savedTimeNarrativeRealtimeUpdates = userResourceSetUpdates(
  RESOURCE_TYPE.SAVED_TIME_NARRATIVE,
);

/** Looks at an identity provider for the settings form that asks. */
export const providerProbeRealtimeUpdates = noResourceSetUpdates(
  "Reads the provider's configuration and stores nothing.",
);

export const billingCodeRealtimeUpdates = workspaceResourceSetUpdates(
  RESOURCE_TYPE.BILLING_CODE,
);

export const firmBillingCodeRealtimeUpdates = organizationResourceSetUpdates(
  RESOURCE_TYPE.BILLING_CODE,
);

export const organizationRealtimeUpdates = organizationResourceSetUpdates(
  RESOURCE_TYPE.ORGANIZATION,
);

export const contactRealtimeUpdates = organizationResourceSetUpdates(
  RESOURCE_TYPE.CONTACT,
);

export const contactDeleteRealtimeUpdates = organizationResourceSetUpdates(
  CONTACT_DELETION_RESOURCE_TYPES,
);

export const documentTypeRealtimeUpdates = organizationResourceSetUpdates(
  RESOURCE_TYPE.DOCUMENT_TYPE,
);

export const numberSeriesRealtimeUpdates = organizationResourceSetUpdates(
  RESOURCE_TYPE.NUMBER_SERIES,
);

export const vatRateRealtimeUpdates = organizationResourceSetUpdates(
  RESOURCE_TYPE.VAT_RATE,
);

export const sellerProfileRealtimeUpdates = organizationResourceSetUpdates(
  RESOURCE_TYPE.SELLER_PROFILE,
);

export const catalogueRealtimeUpdates = organizationResourceSetUpdates(
  RESOURCE_TYPE.AGENT_SKILL,
);

export const clauseRealtimeUpdates = organizationResourceSetUpdates(
  RESOURCE_TYPE.CLAUSE,
);

export const clauseCategoryRealtimeUpdates = organizationResourceSetUpdates(
  RESOURCE_TYPE.CLAUSE_CATEGORY,
);

/** A clause and a category changed together: an import creates both, and
 *  deleting a category uncategorizes its clauses. */
export const clauseAndCategoryRealtimeUpdates = organizationResourceSetUpdates([
  RESOURCE_TYPE.CLAUSE,
  RESOURCE_TYPE.CLAUSE_CATEGORY,
]);

export const clauseVariantRealtimeUpdates = organizationResourceSetUpdates(
  RESOURCE_TYPE.CLAUSE_VARIANT,
);

/** A published version changes the clause and what templates insert from it. */
export const clauseVersionRealtimeUpdates = organizationResourceSetUpdates([
  RESOURCE_TYPE.CLAUSE,
  RESOURCE_TYPE.CLAUSE_VERSION,
]);

/** A deleted clause takes its variants and versions with it. */
export const clauseDeleteRealtimeUpdates = organizationResourceSetUpdates([
  RESOURCE_TYPE.CLAUSE,
  RESOURCE_TYPE.CLAUSE_VARIANT,
  RESOURCE_TYPE.CLAUSE_VERSION,
]);

export const templateCategoryRealtimeUpdates = organizationResourceSetUpdates(
  RESOURCE_TYPE.TEMPLATE_CATEGORY,
);

/** Deleting a category uncategorizes its templates. */
export const templateCategoryDeleteRealtimeUpdates =
  organizationResourceSetUpdates([
    RESOURCE_TYPE.TEMPLATE,
    RESOURCE_TYPE.TEMPLATE_CATEGORY,
  ]);

export const templateRealtimeUpdates = organizationResourceSetUpdates(
  RESOURCE_TYPE.TEMPLATE,
);

/** A stored document is the template's next version and its field list. */
export const templateDocumentRealtimeUpdates = organizationResourceSetUpdates([
  RESOURCE_TYPE.TEMPLATE,
  RESOURCE_TYPE.TEMPLATE_VERSION,
]);

export const templateClauseRealtimeUpdates = organizationResourceSetUpdates(
  RESOURCE_TYPE.TEMPLATE_CLAUSE,
);

export const templateLookupFormatRealtimeUpdates =
  organizationResourceSetUpdates(RESOURCE_TYPE.TEMPLATE_LOOKUP_FORMAT);

export const templateRecipeRealtimeUpdates = organizationResourceSetUpdates(
  RESOURCE_TYPE.TEMPLATE_RECIPE,
);

/** A matter's messages, what was refused and the address it receives them at. */
export const correspondenceRealtimeUpdates = workspaceResourceSetUpdates(
  RESOURCE_TYPE.CORRESPONDENCE,
);

export const documentVersionRealtimeUpdates = workspaceResourceSetUpdates([
  RESOURCE_TYPE.ENTITY,
  RESOURCE_TYPE.ENTITY_VERSION,
  RESOURCE_TYPE.USER_FILE,
]);

export const entityFileRealtimeUpdates = workspaceResourceSetUpdates([
  RESOURCE_TYPE.ENTITY,
  RESOURCE_TYPE.USER_FILE,
]);

export const entityRealtimeUpdates = workspaceResourceSetUpdates(
  RESOURCE_TYPE.ENTITY,
);

export const entityUploadRealtimeUpdates = workspaceResourceSetUpdates([
  RESOURCE_TYPE.ENTITY,
  RESOURCE_TYPE.USER_FILE,
]);

export const entityVersionRealtimeUpdates = workspaceResourceSetUpdates([
  RESOURCE_TYPE.ENTITY,
  RESOURCE_TYPE.ENTITY_VERSION,
  RESOURCE_TYPE.USER_FILE,
]);

export const expenseRealtimeUpdates = workspaceResourceSetUpdates(
  RESOURCE_TYPE.EXPENSE,
);

export const fieldRealtimeUpdates = workspaceResourceSetUpdates(
  RESOURCE_TYPE.FIELD,
);

export const flowRunRealtimeUpdates = workspaceResourceSetUpdates(
  RESOURCE_TYPE.FLOW_RUN,
);

export const invoiceRealtimeUpdates = organizationResourceSetUpdates(
  RESOURCE_TYPE.INVOICE,
);

/** An invoice change that bills time entries and expenses, or returns them to
 *  unbilled. */
export const invoiceWorkRealtimeUpdates = organizationResourceSetUpdates([
  RESOURCE_TYPE.INVOICE,
  RESOURCE_TYPE.TIME_ENTRY,
  RESOURCE_TYPE.EXPENSE,
]);

/** An invoice that takes a number from its series, or gives it back. */
export const invoiceNumberRealtimeUpdates = organizationResourceSetUpdates([
  RESOURCE_TYPE.INVOICE,
  RESOURCE_TYPE.TIME_ENTRY,
  RESOURCE_TYPE.EXPENSE,
  RESOURCE_TYPE.NUMBER_SERIES,
]);

/** An invoice line that bills an expense. */
export const invoiceExpenseRealtimeUpdates = organizationResourceSetUpdates([
  RESOURCE_TYPE.INVOICE,
  RESOURCE_TYPE.EXPENSE,
]);

export const kanbanPlacementRealtimeUpdates = workspaceResourceSetUpdates([
  RESOURCE_TYPE.ENTITY,
  RESOURCE_TYPE.FIELD,
]);

export const legalListRealtimeUpdates = workspaceResourceSetUpdates(
  RESOURCE_TYPE.LEGAL_LIST,
);

/** A verification as its reviewers see it: a review decision changes it. */
export const legalListVerificationRealtimeUpdates = workspaceResourceSetUpdates(
  RESOURCE_TYPE.LEGAL_LIST_VERIFICATION,
);

export const mcpConnectorRealtimeUpdates = organizationResourceSetUpdates(
  RESOURCE_TYPE.MCP_CONNECTOR,
);

export const organizationWorkspaceRealtimeUpdates =
  organizationResourceSetUpdates(RESOURCE_TYPE.WORKSPACE);

export const playbookRunRealtimeUpdates = workspaceResourceSetUpdates([
  RESOURCE_TYPE.ENTITY,
  RESOURCE_TYPE.PROPERTY,
]);

export const propertyRealtimeUpdates = workspaceResourceSetUpdates(
  RESOURCE_TYPE.PROPERTY,
);

export const rateCardRealtimeUpdates = organizationResourceSetUpdates([
  RESOURCE_TYPE.RATE_TABLE,
  RESOURCE_TYPE.RATE_ENTRY,
]);

export const rateRealtimeUpdates = workspaceResourceSetUpdates([
  RESOURCE_TYPE.RATE_TABLE,
  RESOURCE_TYPE.RATE_ENTRY,
]);

export const sharepointRealtimeUpdates = organizationResourceSetUpdates(
  RESOURCE_TYPE.ORGANIZATION,
);

export const skillRealtimeUpdates = organizationResourceSetUpdates([
  RESOURCE_TYPE.AGENT_SKILL,
  RESOURCE_TYPE.AGENT_SKILL_COMMENT,
  RESOURCE_TYPE.AGENT_SKILL_PROPOSAL,
  RESOURCE_TYPE.AGENT_SKILL_RESOURCE,
  RESOURCE_TYPE.AGENT_SKILL_REVISION,
]);

export const styleSetRealtimeUpdates = organizationResourceSetUpdates(
  RESOURCE_TYPE.STYLE_SET,
);

export const taskCreateRealtimeUpdates = workspaceResourceSetUpdates([
  RESOURCE_TYPE.ENTITY,
  RESOURCE_TYPE.LEGAL_LIST,
]);

export const taskRealtimeUpdates = workspaceResourceSetUpdates(
  RESOURCE_TYPE.ENTITY,
);

/** Timers are personal: only their owner's own devices show them. */
export const timerRealtimeUpdates = noResourceSetUpdates(
  "Personal timers: the owner's devices learn of it from the timers.changed user event `announceTimerChange` sends.",
);

/**
 * A timer that ends as a time entry changes the time of its matter and of
 * its owner's week. The timer itself reaches its owner's devices as every
 * other timer change does.
 */
export const timerCompletionRealtimeUpdates = organizationResourceSetUpdates(
  RESOURCE_TYPE.TIME_ENTRY,
);

/** Submitted, approved and returned time spans matters in one call. */
export const timeReviewRealtimeUpdates = organizationResourceSetUpdates(
  RESOURCE_TYPE.TIME_ENTRY,
);

export const timeEntryRealtimeUpdates = workspaceResourceSetUpdates(
  RESOURCE_TYPE.TIME_ENTRY,
);

export const workObligationRealtimeUpdates = workspaceResourceSetUpdates(
  RESOURCE_TYPE.ENTITY,
);

export const workspaceContactRealtimeUpdates = workspaceResourceSetUpdates(
  RESOURCE_TYPE.CONTACT,
);

export const workspaceEntityRealtimeUpdates = workspaceResourceSetUpdates(
  RESOURCE_TYPE.ENTITY,
);

export const workspaceRealtimeUpdates = workspaceResourceSetUpdates(
  RESOURCE_TYPE.WORKSPACE,
);
