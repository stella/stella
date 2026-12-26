import { panic, Result } from "better-result";
import { and, eq, or } from "drizzle-orm";
import * as v from "valibot";

import {
  AGENT_INPUT_ABSENCE,
  AGENT_INPUT_NORMALIZATION_KIND,
  AGENT_INPUT_REFUSAL_REASON,
  type AgentInputRefusalReason,
} from "@stll/agent-input";
import {
  BUSINESS_REGISTRY_LOOKUP_DETAILS,
  CONTACT_TYPES,
  DEFAULT_BUSINESS_REGISTRY_LOOKUP_DETAIL,
  RESOURCE_TYPE,
  resourceRef,
  WORKSPACE_CONTACT_ROLES,
} from "@stll/api-contract";
import { contactBirthDateSchema } from "@stll/api-contract/contact-date";
import {
  MAX_CONTACT_NATIONALITY_CODES,
  updateContactBodySchema,
} from "@stll/api-contract/contact-write";
import { displayNameSchema } from "@stll/api-contract/display-name";
import {
  boundedApiDateSchema,
  businessRegistryQuerySchema,
  contactSearchQuerySchema,
  counterpartyIdentifierSchema,
  matterBillingReferenceSchema,
  matterReferenceInputSchema,
  nonEmptyStringSchema,
  organizationRegisteredNameSchema,
  personNamePartSchema,
  positiveIntegerSchema,
  taskNameSchema,
  taskStatusFilterSchema,
  workflowReasonSchema,
} from "@stll/api-contract/domain-schemas";
import {
  organizationMemberSelectorSchema,
  taskDescriptionSchema,
} from "@stll/api-contract/task-write";
import {
  WORKSPACE_STATUS,
  workspaceAcceptsWrites,
} from "@stll/api-contract/workspace-status";
import { isCountryCode } from "@stll/country-codes";

import { member, user } from "@/api/db/auth-schema";
import {
  abortableTx,
  abortTransaction,
  resultTx,
  safeDbFromScoped,
} from "@/api/db/safe-db";
import type { SafeDb } from "@/api/db/safe-db";
import { entityLinks, LIST_ITEM_TYPES } from "@/api/db/schema";
import { createContactHandler } from "@/api/handlers/contacts/create";
import { deleteContactHandler } from "@/api/handlers/contacts/delete";
import { listContactsPage } from "@/api/handlers/contacts/list-query";
import { validatePersonDetails } from "@/api/handlers/contacts/person-details";
import { updateContactHandler } from "@/api/handlers/contacts/update";
import { deleteEntitiesHandler } from "@/api/handlers/entities/delete";
import { addAssigneeHandler } from "@/api/handlers/tasks/assignees/add";
import { removeAssigneeHandler } from "@/api/handlers/tasks/assignees/remove";
import { createEntityLinkHandler } from "@/api/handlers/tasks/entity-links/create";
import { deleteEntityLinkHandler } from "@/api/handlers/tasks/entity-links/delete";
import {
  decodeTaskListCursor,
  listTasksPage,
} from "@/api/handlers/tasks/list-query";
import { archiveWorkspaceHandler } from "@/api/handlers/workspaces/archive";
import { createWorkspaceContactHandler } from "@/api/handlers/workspaces/contacts/create";
import { deleteWorkspaceContactHandler } from "@/api/handlers/workspaces/contacts/delete";
import { createWorkspaceHandler } from "@/api/handlers/workspaces/create";
import { deleteWorkspaceHandler } from "@/api/handlers/workspaces/delete";
import { unarchiveWorkspaceHandler } from "@/api/handlers/workspaces/unarchive";
import { updateWorkspaceHandler } from "@/api/handlers/workspaces/update";
import { createErrorCapture } from "@/api/lib/analytics/capture";
import type { SafeId } from "@/api/lib/branded-types";
import { COURT_PROCEEDING_OUTPUT } from "@/api/lib/business-registries/court-proceedings";
import {
  BUSINESS_REGISTRY_SLUGS,
  describeRegistrySelection,
  LOOKUP_DETAIL_DESCRIPTION,
  type RegistrySelectionFields,
  validateRegistryLookupSelection,
} from "@/api/lib/business-registries/dispatch";
import {
  COUNTERPARTY_CHECK_KINDS,
  personDateOfBirth,
  runEntityCheckShared,
} from "@/api/lib/business-registries/entity-checks";
import type { CounterpartyCheckSubject } from "@/api/lib/business-registries/entity-checks";
import {
  FACILITY_FILTER_DESCRIPTION,
  registryFacilityFilterSchema,
} from "@/api/lib/business-registries/facility-filter";
import { lookupBusinessRegistryShared } from "@/api/lib/business-registries/registry-lookup";
import {
  DEFAULT_SANCTIONS_COMPANY_ID_COUNTRY,
  POLISH_SANCTIONS_COVERAGE_NOTE,
  SANCTIONS_COMPANY_ID_COUNTRIES,
} from "@/api/lib/business-registries/sanctions-check-vocabulary";
import {
  CHECK_COUNTERPARTY_PROJECTION,
  DELETED_TRUE_PROJECTION,
  LINK_MATTER_CONTACT_LINK_PROJECTION,
  LINK_MATTER_CONTACT_PROJECTION,
  LINK_MATTER_CONTACT_UNLINK_PROJECTION,
  LIST_CONTACTS_PROJECTION,
  LIST_TASKS_PROJECTION,
  LOOKUP_BUSINESS_REGISTRY_PROJECTION,
  SAVE_CONTACT_PROJECTION,
  SAVE_MATTER_PROJECTION,
  SAVE_TASK_PROJECTION,
} from "@/api/lib/chat/projections";
import { lockWorkspaceLifecycle } from "@/api/lib/db/aggregate-lock";
import { readCapped } from "@/api/lib/db/read-bounded";
import {
  emailColumnMatches,
  normalizeEmail,
} from "@/api/lib/email/normalized-email";
import { ENTITY_PRIORITIES, TASK_STATUSES } from "@/api/lib/entity-constants";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LEGAL_LISTS_FEATURE_ID } from "@/api/lib/feature-access/registry";
import type { FlowRunCompletionNotice } from "@/api/lib/flows/flow-run-actor";
import { notifyFlowRunActorOfCompletion } from "@/api/lib/flows/flow-run-completion-notice";
import { decideGateForTask } from "@/api/lib/flows/review-gate-task";
import { externalRefSchema } from "@/api/lib/imports/external-ref";
import { LIMITS } from "@/api/lib/limits";
import { occurredOnSchema } from "@/api/lib/lists/fact-details";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { projectionPayload } from "@/api/lib/projection-totality";
import {
  brandPersistedContactId,
  brandPersistedEntityId,
  brandPersistedEntityLinkId,
  brandPersistedLegalListId,
  brandPersistedLegalListSectionId,
  brandPersistedUserId,
  brandPersistedWorkspaceContactId,
} from "@/api/lib/safe-id-boundaries";
import { flushWorkspaceSearchRepairs } from "@/api/lib/search/projection-repair-flush";
import {
  TASK_ASSIGNEE_FILTER,
  TASK_ASSIGNEE_FILTERS,
} from "@/api/lib/tasks/assigned";
import { createTaskEntityHandler } from "@/api/lib/tasks/create-task-entity";
import {
  nativeTaskInputUsesLegalLists,
  projectNativeTaskListInput,
} from "@/api/lib/tasks/legal-list-access";
import { updateTaskHandler } from "@/api/lib/tasks/update-task";
import { includes } from "@/api/lib/type-guards";
import {
  ACTION_COST_CALL_KIND,
  actionRequestObserver,
} from "@/api/lib/usage/action-costs/context";
import { matterVisibilitySchema } from "@/api/lib/workspaces/matter-visibility";
import { CONTACT_NESTED_INPUT_SCHEMAS } from "@/api/mcp/contact-input";
import { providerFromMcpWebSearchAvailability } from "@/api/mcp/context";
import type { McpRequestResources } from "@/api/mcp/context";
import {
  COURT_PROCEEDING_DEFINITION,
  handleCourtProceedingTool,
} from "@/api/mcp/court-proceeding-tool";
import {
  hasEffectiveAuthority,
  mcpMemberAuthority,
} from "@/api/mcp/effective-authority";
import {
  countryInputSchema,
  countryNormalization,
  cursorInput,
  nullAsAbsent,
  uuidInputSchema,
} from "@/api/mcp/input-schemas";
import {
  fullReadPage,
  listDetailInput,
  listIdsInput,
  resolveListSelection,
} from "@/api/mcp/list-selection";
import {
  deriveTextFieldPaths,
  runTextFieldSpecs,
} from "@/api/mcp/text-field-spec";
import { withThirdPartyOutbound } from "@/api/mcp/third-party-outbound";
import type {
  McpToolDefinition,
  McpToolHandler,
  TypedMcpToolHandler,
} from "@/api/mcp/tool-types";
import { defineMcpToolSet } from "@/api/mcp/tool-types";
import {
  bindWorkspaceRecorder,
  ensureActiveWorkspace,
  ensureWorkspaceAccess,
  entityIdInputSchema,
  errorResult,
  getWorkspaceStatus,
  internalFailureResult,
  invalidCursorResult,
  notFoundResult,
  structuredEgressPlan,
  structuredErrorResult,
  toolDataResult,
  validationErrorResult,
} from "@/api/mcp/tool-utils";
import {
  defineChatProjectionMcpToolOutput,
  defineMcpToolOutput,
  defineValibotMcpTool,
} from "@/api/mcp/valibot-tool-definition";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";

import {
  TASK_DETAIL_TEXT_FIELD_PATHS,
  TASK_DETAIL_TEXT_FIELD_SPECS,
  TASK_LIST_TEXT_FIELD_SPECS,
} from "./matter-tools-text-fields";
/** Statuses a matter can be flipped to through save_matter. */
const MATTER_STATUSES = [
  WORKSPACE_STATUS.active,
  WORKSPACE_STATUS.archived,
] as const;

/**
 * Entity kinds save_task will link a task to. Mirrors link_entity_id's
 * advertised contract (document, folder, or another task) so the up-front
 * target check rejects a non-linkable kind before any mutation runs.
 */
const LINKABLE_ENTITY_KINDS = ["document", "folder", "task"] as const;

// --- save_matter --------------------------------------------------------

const saveMatterArgsSchema = nullAsAbsent(
  v.pipe(
    v.strictObject({
      matter_id: v.optional(
        uuidInputSchema("Matter to update; omit to create"),
      ),
      name: v.optional(
        v.pipe(
          displayNameSchema(),
          v.description("Matter name; required when creating"),
        ),
      ),
      client_id: v.optional(
        uuidInputSchema("Client contact ID; never changes visibility."),
      ),
      visibility: v.optional(
        matterVisibilitySchema(
          "Who sees it unassigned. Default: admins_and_assigned with client_id, else assigned_only.",
        ),
      ),
      confirm_widening: v.optional(
        v.pipe(
          v.literal(true),
          v.description("Needed to widen visibility; ask the user."),
        ),
      ),
      reference: v.optional(
        v.pipe(
          matterReferenceInputSchema,
          v.description("Matter reference (file number)"),
        ),
      ),
      billing_reference: v.optional(
        v.pipe(
          v.nullable(matterBillingReferenceSchema),
          v.description("Billing reference; pass null to clear"),
        ),
      ),
      status: v.optional(
        v.pipe(
          v.picklist(MATTER_STATUSES),
          v.description("Update only: 'archived' or 'active'."),
        ),
      ),
    }),
    // Creating (no matter_id) requires a name.
    v.forward(
      v.partialCheck(
        [["matter_id"], ["name"]],
        ({ matter_id, name }) => matter_id !== undefined || name !== undefined,
        "name is required to create a matter",
      ),
      ["name"],
    ),
    // status applies to an existing matter.
    v.partialCheck(
      [["matter_id"], ["status"]],
      ({ matter_id, status }) =>
        matter_id !== undefined || status === undefined,
      "status applies to an existing matter; pass matter_id",
    ),
    // An update must request at least one change.
    v.partialCheck(
      [
        ["matter_id"],
        ["name"],
        ["client_id"],
        ["reference"],
        ["billing_reference"],
        ["status"],
        ["visibility"],
      ],
      ({
        matter_id,
        name,
        client_id,
        reference,
        billing_reference,
        status,
        visibility,
      }) =>
        matter_id === undefined ||
        name !== undefined ||
        client_id !== undefined ||
        reference !== undefined ||
        billing_reference !== undefined ||
        status !== undefined ||
        visibility !== undefined,
      "Provide at least one change: name, client_id, reference, billing_reference, status, or visibility",
    ),
  ),
);

const handleSaveMatterTool: TypedMcpToolHandler<
  v.InferInput<typeof SAVE_MATTER_PROJECTION>
> = async ({ args, context }) => {
  const parsed = v.safeParse(saveMatterArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  const input = parsed.output;

  // Create branch.
  if (input.matter_id === undefined) {
    if (!hasEffectiveAuthority(context, { workspace: ["create"] })) {
      return errorResult("Forbidden");
    }
    const name = input.name ?? "";
    // Validate the client contact up front so matter creation cannot half-run
    // and then fail on an unknown client. Not transactional: the contact could
    // be deleted between this check and creation (an accepted TOCTOU window).
    if (input.client_id !== undefined) {
      const clientId = brandPersistedContactId(input.client_id);
      const client = await context.scopedDb((tx) =>
        tx.query.contacts.findFirst({
          where: {
            id: { eq: clientId },
            organizationId: { eq: context.organizationId },
          },
          columns: { id: true },
        }),
      );
      if (!client) {
        return notFoundResult("client_id contact not found");
      }
    }
    const created = await Result.gen(() =>
      createWorkspaceHandler({
        userEmail: context.userEmail,
        safeDb: context.safeDb,
        organizationId: context.organizationId,
        userId: context.userId,
        recordAuditEvent: context.recordAuditEvent,
        body: {
          name,
          ...(input.client_id === undefined
            ? {}
            : { clientId: brandPersistedContactId(input.client_id) }),
          ...(input.reference === undefined
            ? {}
            : { reference: input.reference }),
          ...(input.billing_reference === undefined
            ? {}
            : { billingReference: input.billing_reference }),
          ...(input.visibility === undefined
            ? {}
            : { visibility: input.visibility }),
        },
      }),
    );
    if (Result.isError(created)) {
      return internalFailureResult(
        created.error,
        "mcp.handleSaveMatterTool.created_error",
      );
    }
    return toolDataResult(
      projectionPayload(SAVE_MATTER_PROJECTION, {
        matterId: created.value.id,
      }),
    );
  }
  if (!hasEffectiveAuthority(context, { workspace: ["update"] })) {
    return errorResult("Forbidden");
  }
  const workspaceId = ensureWorkspaceAccess({
    context,
    workspaceId: input.matter_id,
  });
  if (!workspaceId) {
    return notFoundResult("Matter not found or not accessible");
  }

  const changes = {
    ...(input.name === undefined ? {} : { name: input.name }),
    ...(input.client_id === undefined
      ? {}
      : { clientId: brandPersistedContactId(input.client_id) }),
    ...(input.reference === undefined ? {} : { reference: input.reference }),
    ...(input.billing_reference === undefined
      ? {}
      : { billingReference: input.billing_reference }),
    ...(input.visibility === undefined ? {} : { visibility: input.visibility }),
  };
  const editsMatter = Object.keys(changes).length > 0;
  // Archived matters are read-only except for an unarchive. The only save_matter
  // request allowed on an archived matter is a pure status:"active" flip
  // (mirrors the HTTP unarchive route, which is the sole mutation mounted
  // outside the active-only workspace group). Any field edit, or re-archiving an
  // already-archived matter, is rejected before touching the backing handlers.
  if (!workspaceAcceptsWrites(getWorkspaceStatus({ context, workspaceId }))) {
    const isPureUnarchive =
      input.status === WORKSPACE_STATUS.active && !editsMatter;
    if (!isPureUnarchive) {
      if (input.status === WORKSPACE_STATUS.archived) {
        return errorResult("Matter is already archived");
      }
      return errorResult("Matter is archived; unarchive it first");
    }
  }

  const recordAuditEvent = bindWorkspaceRecorder(context, workspaceId);

  const applyChanges = async (safeDb: SafeDb) => {
    const write = { safeDb, workspaceId, recordAuditEvent };
    if (editsMatter) {
      const updated = await Result.gen(() =>
        updateWorkspaceHandler({
          actor: {
            userId: context.userId,
            authority: mcpMemberAuthority(context),
          },
          ...write,
          organizationId: context.organizationId,
          body: {
            ...changes,
            ...(input.confirm_widening === undefined
              ? {}
              : { confirmWidening: true }),
          },
        }),
      );
      if (updated.isErr()) {
        return updated;
      }
    }
    if (input.status === WORKSPACE_STATUS.archived) {
      return await Result.gen(() => archiveWorkspaceHandler(write));
    }
    if (input.status === WORKSPACE_STATUS.active) {
      return await Result.gen(() => unarchiveWorkspaceHandler(write));
    }
    return Result.ok(undefined);
  };

  const saved =
    editsMatter && input.status !== undefined
      ? await resultTx(context.safeDb, async (tx) => {
          // Archive checks timers after taking the lifecycle key. Take it before
          // the metadata update locks the same matter row.
          await lockWorkspaceLifecycle(tx, workspaceId);
          return await applyChanges(
            safeDbFromScoped(async (run) => await run(tx)),
          );
        })
      : await applyChanges(context.safeDb);
  if (saved.isErr()) {
    return internalFailureResult(
      saved.error,
      "mcp.handleSaveMatterTool.updated_error",
    );
  }

  return toolDataResult(
    projectionPayload(SAVE_MATTER_PROJECTION, {
      matterId: workspaceId,
      updated: true,
    }),
  );
};

// --- delete_matter ------------------------------------------------------

const deleteMatterArgsSchema = nullAsAbsent(
  v.strictObject({
    matter_id: uuidInputSchema("Matter ID to delete"),
    confirm: v.optional(
      v.pipe(
        v.boolean(),
        v.description(
          "Must be true to run this irreversible operation. Set it only after a " +
            "human user has explicitly approved the deletion.",
        ),
      ),
    ),
  }),
);

const handleDeleteMatterTool: TypedMcpToolHandler<
  v.InferInput<typeof DELETED_TRUE_PROJECTION>
> = async ({ args, context }) => {
  if (!hasEffectiveAuthority(context, { workspace: ["delete"] })) {
    return errorResult("Forbidden");
  }

  const parsed = v.safeParse(deleteMatterArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }

  // The HTTP delete route sits inside the active-only workspace group, so an
  // archived matter cannot be deleted until it is unarchived; mirror that here.
  const workspaceId = ensureActiveWorkspace({
    context,
    workspaceId: parsed.output.matter_id,
  });
  if (typeof workspaceId !== "string") {
    return workspaceId;
  }

  const deleted = await Result.gen(() =>
    deleteWorkspaceHandler({
      actorUserId: context.userId,
      workspaceId,
      organizationId: context.organizationId,
      recordAuditEvent: bindWorkspaceRecorder(context, workspaceId),
    }),
  );
  if (Result.isError(deleted)) {
    return internalFailureResult(
      deleted.error,
      "mcp.handleDeleteMatterTool.deleted_error",
    );
  }
  return toolDataResult(
    projectionPayload(DELETED_TRUE_PROJECTION, {
      deleted: true,
    }),
  );
};

// --- list_contacts ------------------------------------------------------

const listContactsArgsSchema = nullAsAbsent(
  v.strictObject({
    query: v.optional(
      v.pipe(
        contactSearchQuerySchema,
        v.description("Search contact display names"),
      ),
    ),
    type: v.optional(
      v.pipe(v.picklist(CONTACT_TYPES), v.description("Contact kind")),
    ),
    cursor: cursorInput({
      description: "Opaque cursor from the previous page",
    }),
    limit: v.optional(
      v.pipe(
        positiveIntegerSchema(LIMITS.contactsPageSizeMax),
        v.description("Maximum contacts to return"),
      ),
    ),
  }),
);

const handleListContactsTool: TypedMcpToolHandler<
  v.InferInput<typeof LIST_CONTACTS_PROJECTION>
> = async ({ args, context }) => {
  if (!hasEffectiveAuthority(context, { workspace: ["read"] })) {
    return errorResult("Forbidden");
  }

  const parsed = v.safeParse(listContactsArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }

  const listed = await listContactsPage({
    safeDb: context.safeDb,
    organizationId: context.organizationId,
    query: {
      ...(parsed.output.query === undefined ? {} : { q: parsed.output.query }),
      ...(parsed.output.type === undefined ? {} : { type: parsed.output.type }),
      ...(parsed.output.cursor === undefined
        ? {}
        : { cursor: parsed.output.cursor }),
      ...(parsed.output.limit === undefined
        ? {}
        : { limit: parsed.output.limit }),
    },
  });
  if (Result.isError(listed)) {
    return internalFailureResult(
      listed.error,
      "mcp.handleListContactsTool.listed_error",
    );
  }
  const page = projectionPayload(LIST_CONTACTS_PROJECTION, {
    ...listed.value,
    items: listed.value.items.map(({ createdAt, ...contact }) => ({
      ...contact,
      createdAt: createdAt.toISOString(),
    })),
  });

  return toolDataResult(page);
};

// --- save_contact -------------------------------------------------------

/**
 * A date of birth at the precision known, as contacts store it: a year, a
 * year and month, or a full date. Shared by save_contact and
 * check_counterparty, so a date read back from a contact is accepted as is.
 */
const dateOfBirthInputSchema = contactBirthDateSchema;

const CONTACT_SAVE_FIELD_SCHEMAS = {
  prefix: v.pipe(
    updateContactBodySchema.entries.prefix,
    v.description("Name prefix"),
  ),
  middle_name: v.pipe(
    updateContactBodySchema.entries.middleName,
    v.description("Middle name"),
  ),
  suffix: v.pipe(
    updateContactBodySchema.entries.suffix,
    v.description("Name suffix"),
  ),
  emails: v.pipe(
    CONTACT_NESTED_INPUT_SCHEMAS.emails,
    v.description("Email addresses"),
  ),
  phones: v.pipe(
    CONTACT_NESTED_INPUT_SCHEMAS.phones,
    v.description("Phone numbers"),
  ),
  addresses: v.pipe(
    CONTACT_NESTED_INPUT_SCHEMAS.addresses,
    v.description("Postal addresses"),
  ),
  metadata: v.pipe(
    CONTACT_NESTED_INPUT_SCHEMAS.metadata,
    v.description("Data boxes and custom fields"),
  ),
  tags: v.pipe(updateContactBodySchema.entries.tags, v.description("Tags")),
  color: v.pipe(
    updateContactBodySchema.entries.color,
    v.description("Display color"),
  ),
  registration_number: v.pipe(
    updateContactBodySchema.entries.registrationNumber,
    v.description("Business register number"),
  ),
  tax_id: v.pipe(
    updateContactBodySchema.entries.taxId,
    v.description("Business tax number"),
  ),
  vat_id: v.pipe(
    updateContactBodySchema.entries.vatId,
    v.description("VAT number"),
  ),
  vat_payer: v.pipe(
    updateContactBodySchema.entries.vatPayer,
    v.description("VAT payer"),
  ),
  bank_accounts: v.pipe(
    CONTACT_NESTED_INPUT_SCHEMAS.bank_accounts,
    v.description("Bank accounts"),
  ),
  billing_address: v.pipe(
    CONTACT_NESTED_INPUT_SCHEMAS.billing_address,
    v.description("Billing address"),
  ),
  default_hourly_rate: v.pipe(
    updateContactBodySchema.entries.defaultHourlyRate,
    v.description("Hourly rate in minor currency units"),
  ),
  currency: v.pipe(
    updateContactBodySchema.entries.currency,
    v.description("Currency code"),
  ),
  payment_term_days: v.pipe(
    updateContactBodySchema.entries.paymentTermDays,
    v.description("Payment term in days"),
  ),
  invoice_language: v.pipe(
    updateContactBodySchema.entries.invoiceLanguage,
    v.description("Invoice language"),
  ),
  originating_attorney_id: v.pipe(
    updateContactBodySchema.entries.originatingAttorneyId,
    v.description("Originating attorney user ID"),
  ),
  responsible_attorney_id: v.pipe(
    updateContactBodySchema.entries.responsibleAttorneyId,
    v.description("Responsible attorney user ID"),
  ),
} as const;

type ContactNameParts = {
  display_name?: string | undefined;
  first_name?: string | null | undefined;
  last_name?: string | null | undefined;
  organization_name?: string | null | undefined;
  type?: (typeof CONTACT_TYPES)[number] | undefined;
};

/**
 * Display name a create should persist. An explicit `display_name` wins;
 * otherwise it is derived from the name parts the caller did supply (a person
 * from first + last, an organization from its organization name, each falling
 * back to the other). "" means the create carries no name at all, which the
 * schema rejects.
 */
export const deriveContactDisplayName = ({
  display_name,
  first_name,
  last_name,
  organization_name,
  type,
}: ContactNameParts): string => {
  const explicit = display_name?.trim() ?? "";
  if (explicit.length > 0) {
    return explicit;
  }
  const personName = [first_name, last_name]
    .map((part) => part?.trim() ?? "")
    .filter((part) => part.length > 0)
    .join(" ");
  const organizationName = organization_name?.trim() ?? "";

  return type === "organization"
    ? organizationName || personName
    : personName || organizationName;
};

const saveContactArgsSchema = nullAsAbsent(
  v.pipe(
    v.strictObject({
      ...CONTACT_SAVE_FIELD_SCHEMAS,
      contact_id: v.optional(uuidInputSchema("Update ID; omit to create")),
      expected_updated_at: v.optional(
        v.pipe(
          v.string(),
          v.description(
            "On update copy updatedAt from read_contact or save_contact",
          ),
        ),
      ),
      type: v.optional(
        v.pipe(v.picklist(CONTACT_TYPES), v.description("Create kind")),
      ),
      display_name: v.optional(
        v.pipe(
          displayNameSchema({ maxLength: 512 }),
          v.description("Defaults to person or organization name"),
        ),
      ),
      first_name: v.optional(
        v.pipe(
          v.nullable(displayNameSchema({ maxLength: 256, allowEmpty: true })),
          v.description("Given name"),
        ),
      ),
      last_name: v.optional(
        v.pipe(
          v.nullable(displayNameSchema({ maxLength: 256, allowEmpty: true })),
          v.description("Family name"),
        ),
      ),
      organization_name: v.optional(
        v.pipe(
          v.nullable(displayNameSchema({ maxLength: 512, allowEmpty: true })),
          v.description("Organization"),
        ),
      ),
      notes: v.optional(v.pipe(v.nullable(v.string()), v.description("Notes"))),
      date_of_birth: v.optional(
        v.pipe(
          v.nullable(dateOfBirthInputSchema),
          v.description("Birth year, month or date"),
        ),
      ),
      nationality_codes: v.optional(
        v.pipe(
          v.array(countryInputSchema("Nationality country")),
          v.maxLength(MAX_CONTACT_NATIONALITY_CODES),
          v.description("Countries; [] clears"),
        ),
      ),
      external: v.optional(
        v.pipe(
          externalRefSchema,
          v.description("Create only; unique source/id."),
        ),
      ),
    }),
    v.forward(
      v.partialCheck(
        [["contact_id"], ["external"]],
        ({ contact_id, external }) =>
          contact_id === undefined || external === undefined,
        "external can only be set when creating a contact",
      ),
      ["external"],
    ),
    // An update names the version it was read at, so it cannot overwrite a
    // change made since.
    v.forward(
      v.partialCheck(
        [["contact_id"], ["expected_updated_at"]],
        ({ contact_id, expected_updated_at }) =>
          contact_id === undefined || expected_updated_at !== undefined,
        "expected_updated_at is required to update a contact; read it with read_contact",
      ),
      ["expected_updated_at"],
    ),
    // Creating (no contact_id) requires type and a name to display.
    v.forward(
      v.partialCheck(
        [["contact_id"], ["type"]],
        ({ contact_id, type }) =>
          contact_id !== undefined || type !== undefined,
        "type is required to create a contact",
      ),
      ["type"],
    ),
    v.forward(
      v.partialCheck(
        [
          ["contact_id"],
          ["type"],
          ["display_name"],
          ["first_name"],
          ["last_name"],
          ["organization_name"],
        ],
        (input) =>
          input.contact_id !== undefined ||
          deriveContactDisplayName(input).length > 0,
        "display_name is required to create a contact, or first_name/last_name (person) or organization_name (organization) to derive it from",
      ),
      ["display_name"],
    ),
  ),
);

type SaveContactInput = v.InferOutput<typeof saveContactArgsSchema>;

const projectBillingContactCreateFields = (input: SaveContactInput) => ({
  ...(input.vat_payer === undefined ? {} : { vatPayer: input.vat_payer }),
  ...(input.bank_accounts === undefined || input.bank_accounts === null
    ? {}
    : { bankAccounts: input.bank_accounts }),
  ...(input.billing_address === undefined || input.billing_address === null
    ? {}
    : { billingAddress: input.billing_address }),
  ...(input.default_hourly_rate === undefined ||
  input.default_hourly_rate === null
    ? {}
    : { defaultHourlyRate: input.default_hourly_rate }),
  ...(input.currency === undefined || input.currency === null
    ? {}
    : { currency: input.currency }),
  ...(input.payment_term_days === undefined || input.payment_term_days === null
    ? {}
    : { paymentTermDays: input.payment_term_days }),
  ...(input.invoice_language === undefined
    ? {}
    : { invoiceLanguage: input.invoice_language }),
  ...(input.originating_attorney_id === undefined ||
  input.originating_attorney_id === null
    ? {}
    : { originatingAttorneyId: input.originating_attorney_id }),
  ...(input.responsible_attorney_id === undefined ||
  input.responsible_attorney_id === null
    ? {}
    : { responsibleAttorneyId: input.responsible_attorney_id }),
});

const projectAdditionalContactCreateFields = (input: SaveContactInput) => ({
  ...(input.prefix === undefined || input.prefix === null
    ? {}
    : { prefix: input.prefix }),
  ...(input.middle_name === undefined || input.middle_name === null
    ? {}
    : { middleName: input.middle_name }),
  ...(input.suffix === undefined || input.suffix === null
    ? {}
    : { suffix: input.suffix }),
  ...(input.emails === undefined || input.emails === null
    ? {}
    : { emails: input.emails }),
  ...(input.phones === undefined || input.phones === null
    ? {}
    : { phones: input.phones }),
  ...(input.addresses === undefined || input.addresses === null
    ? {}
    : { addresses: input.addresses }),
  ...(input.metadata === undefined || input.metadata === null
    ? {}
    : { metadata: input.metadata }),
  ...(input.tags === undefined || input.tags === null
    ? {}
    : { tags: input.tags }),
  ...(input.color === undefined || input.color === null
    ? {}
    : { color: input.color }),
  ...(input.registration_number === undefined ||
  input.registration_number === null
    ? {}
    : { registrationNumber: input.registration_number }),
  ...(input.tax_id === undefined || input.tax_id === null
    ? {}
    : { taxId: input.tax_id }),
  ...(input.vat_id === undefined || input.vat_id === null
    ? {}
    : { vatId: input.vat_id }),
  ...projectBillingContactCreateFields(input),
});

const projectContactCreateFields = (input: SaveContactInput) => ({
  ...(input.first_name === undefined || input.first_name === null
    ? {}
    : { firstName: input.first_name }),
  ...(input.last_name === undefined || input.last_name === null
    ? {}
    : { lastName: input.last_name }),
  ...(input.organization_name === undefined || input.organization_name === null
    ? {}
    : { organizationName: input.organization_name }),
  ...(input.notes === undefined || input.notes === null
    ? {}
    : { notes: input.notes }),
  ...(input.date_of_birth === null || input.date_of_birth === undefined
    ? {}
    : { dateOfBirth: input.date_of_birth }),
  ...(input.nationality_codes === undefined
    ? {}
    : { nationalityCodes: input.nationality_codes }),
  ...projectAdditionalContactCreateFields(input),
});

const projectContactUpdateFields = (input: SaveContactInput) => ({
  ...(input.type === undefined ? {} : { type: input.type }),
  ...(input.display_name === undefined
    ? {}
    : { displayName: input.display_name }),
  ...(input.first_name === undefined ? {} : { firstName: input.first_name }),
  ...(input.last_name === undefined ? {} : { lastName: input.last_name }),
  ...(input.organization_name === undefined
    ? {}
    : { organizationName: input.organization_name }),
  ...(input.notes === undefined ? {} : { notes: input.notes }),
  ...(input.date_of_birth === undefined
    ? {}
    : { dateOfBirth: input.date_of_birth }),
  ...(input.nationality_codes === undefined
    ? {}
    : { nationalityCodes: input.nationality_codes }),
  ...(input.prefix === undefined ? {} : { prefix: input.prefix }),
  ...(input.middle_name === undefined ? {} : { middleName: input.middle_name }),
  ...(input.suffix === undefined ? {} : { suffix: input.suffix }),
  ...(input.emails === undefined ? {} : { emails: input.emails }),
  ...(input.phones === undefined ? {} : { phones: input.phones }),
  ...(input.addresses === undefined ? {} : { addresses: input.addresses }),
  ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
  ...(input.tags === undefined ? {} : { tags: input.tags }),
  ...(input.color === undefined ? {} : { color: input.color }),
  ...(input.registration_number === undefined
    ? {}
    : { registrationNumber: input.registration_number }),
  ...(input.tax_id === undefined ? {} : { taxId: input.tax_id }),
  ...(input.vat_id === undefined ? {} : { vatId: input.vat_id }),
  ...(input.vat_payer === undefined ? {} : { vatPayer: input.vat_payer }),
  ...(input.bank_accounts === undefined
    ? {}
    : { bankAccounts: input.bank_accounts }),
  ...(input.billing_address === undefined
    ? {}
    : { billingAddress: input.billing_address }),
  ...(input.default_hourly_rate === undefined
    ? {}
    : { defaultHourlyRate: input.default_hourly_rate }),
  ...(input.currency === undefined ? {} : { currency: input.currency }),
  ...(input.payment_term_days === undefined
    ? {}
    : { paymentTermDays: input.payment_term_days }),
  ...(input.invoice_language === undefined
    ? {}
    : { invoiceLanguage: input.invoice_language }),
  ...(input.originating_attorney_id === undefined
    ? {}
    : { originatingAttorneyId: input.originating_attorney_id }),
  ...(input.responsible_attorney_id === undefined
    ? {}
    : { responsibleAttorneyId: input.responsible_attorney_id }),
});

const SAVE_CONTACT_REREAD_HINT =
  "Call read_contact and check whether the fields you are changing still hold " +
  "what you expected; for a field it does not return, ask the user. Then call " +
  "save_contact again with its updatedAt as expected_updated_at.";

const handleSaveContactTool: TypedMcpToolHandler<
  v.InferInput<typeof SAVE_CONTACT_PROJECTION>
> = async ({ args, context }) => {
  const parsed = v.safeParse(saveContactArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues, undefined, {
      date_of_birth: "dateOfBirth",
    });
  }
  const input = parsed.output;

  // Create branch.
  if (input.contact_id === undefined) {
    if (!hasEffectiveAuthority(context, { contact: ["create"] })) {
      return errorResult("Forbidden");
    }
    const { type } = input;
    if (type === undefined) {
      return panic("save_contact create branch reached without type");
    }
    const displayName = deriveContactDisplayName(input);
    const detailsError = validatePersonDetails({
      type,
      dateOfBirth: input.date_of_birth,
      nationalityCodes: input.nationality_codes,
    });
    if (detailsError) {
      return internalFailureResult(
        detailsError,
        "mcp.handleSaveContactTool.detailsError",
      );
    }
    const created = await Result.gen(() =>
      createContactHandler({
        safeDb: context.safeDb,
        organizationId: context.organizationId,
        userId: context.userId,
        recordAuditEvent: context.recordAuditEvent,
        body: {
          type,
          displayName,
          ...projectContactCreateFields(input),
          ...(input.external === undefined ? {} : { external: input.external }),
        },
      }),
    );
    if (Result.isError(created)) {
      return internalFailureResult(
        created.error,
        "mcp.handleSaveContactTool.created_error",
      );
    }
    return toolDataResult(
      projectionPayload(SAVE_CONTACT_PROJECTION, {
        contactId: created.value.id,
        updatedAt: created.value.updatedAt.toISOString(),
      }),
    );
  }
  if (!hasEffectiveAuthority(context, { contact: ["update"] })) {
    return errorResult("Forbidden");
  }
  const expectedUpdatedAt = input.expected_updated_at;
  if (expectedUpdatedAt === undefined) {
    return panic("save_contact update branch reached without a version");
  }
  const contactId = brandPersistedContactId(input.contact_id);
  const body = projectContactUpdateFields(input);
  if (Object.keys(body).length === 0) {
    return errorResult("Provide at least one field to change");
  }
  const updated = await Result.gen(() =>
    updateContactHandler({
      safeDb: context.safeDb,
      organizationId: context.organizationId,
      contactId,
      recordAuditEvent: context.recordAuditEvent,
      body: { ...body, expectedUpdatedAt },
    }),
  );
  if (Result.isError(updated)) {
    if (HandlerError.is(updated.error) && updated.error.status === 409) {
      return structuredErrorResult({
        code: "conflict",
        message: "The contact changed since it was read, so nothing was saved",
        hint: SAVE_CONTACT_REREAD_HINT,
      });
    }
    return internalFailureResult(
      updated.error,
      "mcp.handleSaveContactTool.updated_error",
    );
  }
  return toolDataResult(
    projectionPayload(SAVE_CONTACT_PROJECTION, {
      contactId: updated.value.id,
      updatedAt: updated.value.updatedAt,
    }),
  );
};

// --- delete_contact -----------------------------------------------------

const deleteContactArgsSchema = nullAsAbsent(
  v.strictObject({
    contact_id: uuidInputSchema("Contact ID to delete"),
    confirm: v.optional(
      v.pipe(
        v.boolean(),
        v.description(
          "Must be true to run this irreversible operation. Set it only after a " +
            "human user has explicitly approved the deletion.",
        ),
      ),
    ),
  }),
);

const handleDeleteContactTool: TypedMcpToolHandler<
  v.InferInput<typeof DELETED_TRUE_PROJECTION>
> = async ({ args, context }) => {
  if (!hasEffectiveAuthority(context, { contact: ["delete"] })) {
    return errorResult("Forbidden");
  }

  const parsed = v.safeParse(deleteContactArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }

  const deleted = await Result.gen(() =>
    deleteContactHandler({
      safeDb: context.safeDb,
      organizationId: context.organizationId,
      contactId: brandPersistedContactId(parsed.output.contact_id),
      recordAuditEvent: context.recordAuditEvent,
      flushWorkspaceSearchRepairs,
    }),
  );
  if (Result.isError(deleted)) {
    return internalFailureResult(
      deleted.error,
      "mcp.handleDeleteContactTool.deleted_error",
    );
  }
  return toolDataResult(
    projectionPayload(DELETED_TRUE_PROJECTION, {
      deleted: true,
    }),
  );
};

// --- lookup_business_registry -------------------------------------------

const lookupBusinessRegistryArgsSchema = nullAsAbsent(
  v.strictObject({
    registry: v.pipe(
      v.picklist(BUSINESS_REGISTRY_SLUGS),
      v.description(describeRegistrySelection(BUSINESS_REGISTRY_SLUGS)),
    ),
    query: v.optional(
      v.pipe(
        businessRegistryQuerySchema,
        v.description(
          "Register ID (company/VAT number, LEI, FDIC certificate) or name; KRS names are verified",
        ),
      ),
    ),
    legal_jurisdiction: v.optional(
      v.pipe(
        businessRegistryQuerySchema,
        v.description("GLEIF name search: ISO country or subdivision code"),
      ),
    ),
    location: v.optional(
      v.pipe(
        businessRegistryQuerySchema,
        v.description("us-fdic name search: HQ city and/or state code"),
      ),
    ),
    detail: v.optional(
      v.pipe(
        v.picklist(BUSINESS_REGISTRY_LOOKUP_DETAILS),
        v.description(LOOKUP_DETAIL_DESCRIPTION),
      ),
      DEFAULT_BUSINESS_REGISTRY_LOOKUP_DETAIL,
    ),
    facility: v.optional(
      v.pipe(
        registryFacilityFilterSchema,
        v.description(FACILITY_FILTER_DESCRIPTION),
      ),
    ),
  }),
);

const handleLookupBusinessRegistryTool = withThirdPartyOutbound<
  v.InferInput<typeof LOOKUP_BUSINESS_REGISTRY_PROJECTION>
>(async ({ args, context, permit }) => {
  if (!hasEffectiveAuthority(context, { workspace: ["read"] })) {
    return errorResult("Forbidden");
  }

  const parsed = v.safeParse(lookupBusinessRegistryArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }

  const invalidRegistrySelection = validateRegistryLookupSelection({
    registry: parsed.output.registry,
    detail: parsed.output.detail,
    query: parsed.output.query,
    fields: {
      query: "query",
      detail: "detail",
    } satisfies RegistrySelectionFields<typeof parsed.output>,
  });
  if (invalidRegistrySelection) {
    return internalFailureResult(
      invalidRegistrySelection,
      "mcp.handleLookupBusinessRegistryTool.result_error",
    );
  }
  const observer = actionRequestObserver(
    context.organizationId,
    ACTION_COST_CALL_KIND.registryRequest,
  );
  const result = await lookupBusinessRegistryShared({
    observer,
    permit,
    scopedDb: context.scopedDb,
    organizationId: context.organizationId,
    registry: parsed.output.registry,
    q: parsed.output.query,
    facility: parsed.output.facility,
    detail: parsed.output.detail,
    ...((parsed.output.legal_jurisdiction !== undefined ||
      parsed.output.location !== undefined) && {
      searchFilters: {
        legalJurisdiction: parsed.output.legal_jurisdiction,
        location: parsed.output.location,
      },
    }),
    executeLookup: context.testDependencies?.executeRegistryLookup,
    loadWebSearch: async () => {
      const webSearch = await context.loadWebSearchProvider?.();
      if (webSearch === undefined) {
        return Result.ok(null);
      }
      if (webSearch.isErr()) {
        return webSearch;
      }
      const provider = providerFromMcpWebSearchAvailability(webSearch.value);
      if (provider === null) {
        return Result.ok(null);
      }
      return Result.ok({
        provider,
        observer: actionRequestObserver(
          context.organizationId,
          ACTION_COST_CALL_KIND.webSearchRequest,
        ).onRequest,
      });
    },
  });
  if (Result.isError(result)) {
    return internalFailureResult(
      result.error,
      "mcp.handleLookupBusinessRegistryTool.result_error",
    );
  }
  // Passthrough: the output is public business-register data and the query is
  // caller-supplied, so no tenant-authored text needs redaction. Forwarded
  // verbatim, so the projection tie is on the shared lookup's return type.
  return toolDataResult(
    projectionPayload(LOOKUP_BUSINESS_REGISTRY_PROJECTION, result.value),
  );
});

// --- check_counterparty -------------------------------------------------

const checkCounterpartySubjectSchema = v.variant("type", [
  v.strictObject({
    type: v.pipe(v.literal("company-id"), v.description("Business ID")),
    company_id: v.pipe(
      counterpartyIdentifierSchema,
      v.description(
        "Business ID (e.g. IČO 26863154); sanctions resolves its registered name.",
      ),
    ),
    country: v.optional(
      countryInputSchema(
        "ID country: CZ, SK, PL or GB; Polish sanctions screening takes a 10-digit KRS number.",
      ),
      DEFAULT_SANCTIONS_COMPANY_ID_COUNTRY,
    ),
  }),
  v.strictObject({
    type: v.pipe(v.literal("tax-id"), v.description("Taxpayer")),
    tax_id: v.pipe(
      counterpartyIdentifierSchema,
      v.description("Tax ID, e.g. DIČ CZ45274649"),
    ),
  }),
  v.strictObject({
    type: v.pipe(v.literal("person"), v.description("Person")),
    first_name: v.pipe(personNamePartSchema, v.description("First name")),
    last_name: v.pipe(personNamePartSchema, v.description("Surname")),
    birth_date: v.optional(
      v.pipe(
        boundedApiDateSchema,
        v.description(
          "Full birth date; use date_of_birth for partial dates, never invent a day.",
        ),
      ),
    ),
    date_of_birth: v.optional(
      v.pipe(
        dateOfBirthInputSchema,
        v.description(
          "Birth date at known precision, as read_contact returns.",
        ),
      ),
    ),
    nationality_codes: v.optional(
      v.pipe(
        v.array(countryInputSchema("Nationality country")),
        v.maxLength(MAX_CONTACT_NATIONALITY_CODES),
        v.description("Known nationalities for sanctions"),
      ),
    ),
  }),
  v.strictObject({
    type: v.pipe(
      v.literal("organization"),
      v.description("Organization name (sanctions only)"),
    ),
    name: v.pipe(
      organizationRegisteredNameSchema,
      v.description("Registered name"),
    ),
    company_id: v.optional(
      v.pipe(
        counterpartyIdentifierSchema,
        v.description("Known registration number; screened with the name"),
      ),
    ),
  }),
]);

const checkCounterpartyInputSchema = v.strictObject({
  check: v.pipe(
    v.picklist(COUNTERPARTY_CHECK_KINDS),
    v.description(
      "cz-insolvency: ISIR proceedings, company ID or person with full birth date. " +
        "cz-vat-reliability: unreliable payer and bank accounts, tax ID or derived CZ+IČO. " +
        "pl-vat-status: Polish domestic VAT registration for a NIP supplied as a tax ID. " +
        "sk-vat-status, sk-tax-reliability, sk-tax-arrears: Slovak company IČO with country SK. " +
        "sanctions: supported EU, UN and national lists; company ID, organization name, " +
        "or person with any known birth date and nationalities.",
    ),
  ),
  subject: v.pipe(
    checkCounterpartySubjectSchema,
    v.description("Subject to screen"),
  ),
  as_of: v.optional(
    v.pipe(
      boundedApiDateSchema,
      v.description(
        "Date for pl-vat-status only. Defaults to today in Poland.",
      ),
    ),
  ),
});

/**
 * Shared with the chat tool: both surfaces run the call through the same
 * agent-input boundary (country names, lower-case codes, null placeholders)
 * and then parse it with this schema, so they accept the same call.
 */
export const CHECK_COUNTERPARTY_ARGS_SCHEMA = nullAsAbsent(
  checkCounterpartyInputSchema,
);

/** A refused subject names the `subject` property it refuses and why. */
const invalidCounterpartySubject = ({
  property,
  reason,
  message,
  hint,
}: {
  property: "country" | "nationality_codes";
  reason: AgentInputRefusalReason;
  message: string;
  hint: string;
}) =>
  Result.err(
    new HandlerError({
      status: 400,
      code: "validation_error",
      message,
      hint,
      issues: [{ path: `subject.${property}`, message, reason }],
    }),
  );

/** The subject as the shared check reads it, from the tool's snake_case input. */
export const toCounterpartyCheckSubject = (
  subject: v.InferOutput<typeof checkCounterpartySubjectSchema>,
): Result<CounterpartyCheckSubject, HandlerError> => {
  switch (subject.type) {
    case "company-id": {
      const { country } = subject;
      return includes(SANCTIONS_COMPANY_ID_COUNTRIES, country)
        ? Result.ok({
            type: "company-id",
            value: subject.company_id,
            country,
          })
        : invalidCounterpartySubject({
            property: "country",
            reason: AGENT_INPUT_REFUSAL_REASON.notAdmitted,
            message: `Company IDs from ${country} are not read`,
            hint: "Send a CZ, SK, PL or GB company ID, or the company's name as an organization subject.",
          });
    }
    case "tax-id": {
      return Result.ok({ type: "tax-id", value: subject.tax_id });
    }
    case "person": {
      const codes = subject.nationality_codes ?? [];
      const nationalityCodes = codes.filter(isCountryCode);
      if (nationalityCodes.length !== codes.length) {
        return invalidCounterpartySubject({
          property: "nationality_codes",
          reason: AGENT_INPUT_REFUSAL_REASON.unrecognized,
          message: "Nationalities must be ISO 3166-1 alpha-2 country codes",
          hint: 'Send each nationality as a two-letter code, e.g. "CZ".',
        });
      }
      return personDateOfBirth({
        birthDate: subject.birth_date,
        dateOfBirth: subject.date_of_birth,
      }).map((dateOfBirth): CounterpartyCheckSubject => ({
        type: "person",
        firstName: subject.first_name,
        lastName: subject.last_name,
        dateOfBirth,
        nationalityCodes,
      }));
    }
    case "organization": {
      return Result.ok({
        type: "organization",
        name: subject.name,
        companyId: subject.company_id ?? null,
      });
    }
    default: {
      subject satisfies never;
      return panic("Unhandled subject");
    }
  }
};

const handleCheckCounterpartyTool = withThirdPartyOutbound<
  v.InferInput<typeof CHECK_COUNTERPARTY_PROJECTION>
>(async ({ args, context, permit }) => {
  if (!hasEffectiveAuthority(context, { workspace: ["read"] })) {
    return errorResult("Forbidden");
  }

  const parsed = v.safeParse(CHECK_COUNTERPARTY_ARGS_SCHEMA, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }

  const subject = toCounterpartyCheckSubject(parsed.output.subject);
  if (Result.isError(subject)) {
    return internalFailureResult(
      subject.error,
      "mcp.handleCheckCounterpartyTool.subject_error",
    );
  }
  const observer = actionRequestObserver(
    context.organizationId,
    ACTION_COST_CALL_KIND.registryRequest,
  );
  const result = await runEntityCheckShared({
    observer,
    permit,
    check: parsed.output.check,
    subject: subject.value,
    asOf: parsed.output.as_of,
    runCheck: context.testDependencies?.runEntityCheck,
    sanctions: {
      scopedDb: context.scopedDb,
      organizationId: context.organizationId,
      executeLookup: context.testDependencies?.executeRegistryLookup,
      runSanctionsCheck: context.testDependencies?.runSanctionsCheck,
    },
  });
  if (Result.isError(result)) {
    return internalFailureResult(
      result.error,
      "mcp.handleCheckCounterpartyTool.result_error",
    );
  }
  // Passthrough: public-register and public-list data about a subject the
  // caller named.
  return toolDataResult(
    projectionPayload(CHECK_COUNTERPARTY_PROJECTION, result.value),
  );
});

// --- list_tasks ---------------------------------------------------------

/** Resolve the accessible workspace owning a task, confined to kind "task". */
type ResolvedTask =
  | { status: "ok"; workspaceId: SafeId<"workspace"> }
  | { status: "not-found" }
  | { status: "wrong-kind" };

const resolveTaskWorkspace = async ({
  context,
  taskId,
}: {
  context: McpRequestResources;
  taskId: SafeId<"entity">;
}): Promise<ResolvedTask> => {
  if (context.accessibleWorkspaceIds.length === 0) {
    return { status: "not-found" };
  }
  const entity = await context.scopedDb((tx) =>
    tx.query.entities.findFirst({
      where: {
        id: { eq: taskId },
        workspaceId: { in: context.accessibleWorkspaceIds },
      },
      columns: { workspaceId: true, kind: true },
    }),
  );
  if (!entity) {
    return { status: "not-found" };
  }
  if (entity.kind !== "task") {
    return { status: "wrong-kind" };
  }
  return { status: "ok", workspaceId: entity.workspaceId };
};

const listTasksArgsSchema = nullAsAbsent(
  v.strictObject({
    matter_id: v.optional(
      uuidInputSchema("Matter ID to list tasks in; omit for every matter"),
    ),
    // A task is an entity: the kind is what has its matter access checked.
    ids: listIdsInput(
      v.pipe(
        v.string(),
        v.uuid(),
        v.metadata({ "x-stella-resource-kind": "entity" }),
      ),
    ),
    detail: listDetailInput(),
    assignee: v.optional(
      v.pipe(
        v.picklist(TASK_ASSIGNEE_FILTERS),
        v.description(
          "'me': your assignments; 'unassigned': tasks with no assignee",
        ),
      ),
      TASK_ASSIGNEE_FILTER.ANY,
    ),
    date_from: v.optional(
      v.pipe(
        boundedApiDateSchema,
        v.description(
          "List only tasks due on or after this ISO date (YYYY-MM-DD)",
        ),
      ),
    ),
    date_to: v.optional(
      v.pipe(
        boundedApiDateSchema,
        v.description(
          "List only tasks due on or before this ISO date (YYYY-MM-DD)",
        ),
      ),
    ),
    status: v.optional(
      v.pipe(
        taskStatusFilterSchema,
        v.description("List only tasks with this status"),
      ),
    ),
    limit: v.optional(
      v.pipe(
        positiveIntegerSchema(LIMITS.myTasksPageSizeMax),
        v.description("Max tasks to return"),
      ),
      LIMITS.myTasksPageSizeDefault,
    ),
    cursor: cursorInput({
      description: "nextCursor from the previous page",
    }),
  }),
);

const readTaskDetail = async ({
  context,
  taskId,
  workspaceId,
}: {
  context: McpRequestResources;
  taskId: SafeId<"entity">;
  workspaceId: SafeId<"workspace">;
}) => {
  const linkColumns = {
    id: true,
    linkType: true,
    sourceEntityId: true,
    targetEntityId: true,
  } as const;
  const linkWith = {
    sourceEntity: { columns: { id: true, name: true, kind: true } },
    targetEntity: { columns: { id: true, name: true, kind: true } },
  } as const;

  // Serialize on one scopedDb client: a single pooled connection cannot
  // multiplex concurrent queries, so these run sequentially rather than under
  // Promise.all on the shared tx.
  return await context.scopedDb(async (tx) => {
    const task = await tx.query.entities.findFirst({
      where: { id: { eq: taskId }, workspaceId: { eq: workspaceId } },
      columns: {
        id: true,
        name: true,
        status: true,
        priority: true,
        listItemType: true,
        dueDate: true,
        startAt: true,
        endAt: true,
        location: true,
        agendaKind: true,
      },
    });

    const assignees = await tx.query.taskAssignees.findMany({
      where: {
        entityId: { eq: taskId },
        workspaceId: { eq: workspaceId },
      },
      columns: { role: true },
      with: { user: { columns: { id: true, name: true } } },
      limit: LIMITS.workspaceMembersCount,
    });
    const linksWhere = async (
      end:
        | { sourceEntityId: { eq: SafeId<"entity"> } }
        | { targetEntityId: { eq: SafeId<"entity"> } },
    ) =>
      await readCapped(
        (limit) =>
          tx.query.entityLinks.findMany({
            where: { workspaceId: { eq: workspaceId }, ...end },
            columns: linkColumns,
            with: linkWith,
            orderBy: { id: "asc" },
            limit,
          }),
        LIMITS.taskEntityLinksPerDirectionMax,
      );
    const outgoing = await linksWhere({ sourceEntityId: { eq: taskId } });
    const incoming = await linksWhere({ targetEntityId: { eq: taskId } });
    const linkReads = [outgoing, incoming];
    const linkRows = linkReads.flatMap((read) =>
      read.type === "complete" ? read.rows : read.shown,
    );
    const partialReads = linkReads.filter(({ type }) => type === "partial");
    return {
      assigneeRows: assignees,
      linkRows,
      linksTotal:
        partialReads.length === 0
          ? linkRows.length
          : // The count is a later statement: links removed in between must
            // not bring it below the links returned here and the one each
            // partial read saw beyond its own.
            Math.max(
              await tx.$count(
                entityLinks,
                and(
                  eq(entityLinks.workspaceId, workspaceId),
                  or(
                    eq(entityLinks.sourceEntityId, taskId),
                    eq(entityLinks.targetEntityId, taskId),
                  ),
                ),
              ),
              linkRows.length + partialReads.length,
            ),
      taskRow: task,
    };
  });
};

const handleListTasksTool: TypedMcpToolHandler<
  v.InferInput<typeof LIST_TASKS_PROJECTION>
> = async ({ args, context }) => {
  if (!hasEffectiveAuthority(context, { workspace: ["read"] })) {
    return errorResult("Forbidden");
  }

  const parsed = v.safeParse(listTasksArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  const input = parsed.output;
  const selection = resolveListSelection(input);
  if (!selection.ok) {
    return selection.refusal;
  }

  let fullTask: FullTaskRead | undefined;
  if (selection.full !== undefined) {
    const read = await readFullTask({
      context,
      matterId: input.matter_id,
      taskId: brandPersistedEntityId(selection.full),
    });
    if (!read.ok) {
      return read.refusal;
    }
    fullTask = read.value;
  }

  // One matter when matter_id is given, otherwise every matter in this
  // request's access map, through the same query either way.
  let workspaceIds: readonly SafeId<"workspace">[] =
    context.accessibleWorkspaceIds;
  if (input.matter_id !== undefined) {
    const workspaceId = ensureWorkspaceAccess({
      context,
      workspaceId: input.matter_id,
    });
    if (!workspaceId) {
      return notFoundResult("Matter not found or not accessible");
    }
    workspaceIds = [workspaceId];
  }

  const cursor =
    input.cursor === undefined ? null : decodeTaskListCursor(input.cursor);
  if (input.cursor !== undefined && cursor === null) {
    return invalidCursorResult({ cursor: input.cursor, tool: "list_tasks" });
  }

  const listed = await listTasksPage({
    safeDb: context.safeDb,
    organizationId: context.organizationId,
    userId: context.userId,
    workspaceIds,
    query: {
      ids: selection.ids?.map((id) => brandPersistedEntityId(id)),
      // A task named by its id is answered whatever kind of list item it is.
      everyItemType: selection.ids !== undefined,
      // A full read names its task, so what narrows a listing does not
      // apply to it: the task is read whatever its status, assignee or date.
      ...(fullTask === undefined
        ? {
            status: input.status,
            assignee: input.assignee,
            dateFrom: input.date_from,
            dateTo: input.date_to,
          }
        : {}),
      limit: input.limit,
      cursor,
    },
  });
  if (Result.isError(listed)) {
    return internalFailureResult(
      listed.error,
      "mcp.handleListTasksTool.listed_error",
    );
  }

  let tasks: ListedTask[] = listed.value.items.map((task) => ({ ...task }));
  if (selection.full !== undefined) {
    // A full read answers the one task it names, or says it is not there.
    const found = fullReadPage(tasks, selection.full);
    if (found === undefined || fullTask === undefined) {
      return notFoundResult("Not found");
    }
    found[0].detail = fullTask;
    tasks = found;
  }
  const payload = projectionPayload(LIST_TASKS_PROJECTION, {
    tasks,
    nextCursor: listed.value.nextCursor,
  });
  const textFields = [
    ...runTextFieldSpecs(TASK_LIST_TEXT_FIELD_SPECS, payload),
    ...runTextFieldSpecs(TASK_DETAIL_TEXT_FIELD_SPECS, payload),
  ];

  return structuredEgressPlan({ payload, textFields });
};

type ListedTask = v.InferInput<typeof LIST_TASKS_PROJECTION>["tasks"][number];
type FullTaskRead = NonNullable<ListedTask["detail"]>;

/** What a full read adds to its one task: fields, assignees and links. */
const readFullTask = async ({
  context,
  matterId,
  taskId,
}: {
  context: McpRequestResources;
  matterId: string | undefined;
  taskId: SafeId<"entity">;
}): Promise<
  | { ok: true; value: FullTaskRead }
  | {
      ok: false;
      refusal: ReturnType<typeof errorResult | typeof notFoundResult>;
    }
> => {
  const owner = await resolveTaskWorkspace({ context, taskId });
  if (owner.status === "wrong-kind") {
    return { ok: false, refusal: errorResult("Not a task entity") };
  }
  if (owner.status !== "ok") {
    return { ok: false, refusal: notFoundResult("Not found") };
  }
  // When matter_id is also supplied it must name the task's own matter;
  // otherwise a task from a different accessible matter would be returned.
  // Mirrors the save_task pairing check.
  if (matterId !== undefined && matterId !== owner.workspaceId) {
    return {
      ok: false,
      refusal: errorResult("The task does not belong to matter_id"),
    };
  }
  const { taskRow, assigneeRows, linkRows, linksTotal } = await readTaskDetail({
    context,
    taskId,
    workspaceId: owner.workspaceId,
  });
  if (!taskRow) {
    return { ok: false, refusal: notFoundResult("Not found") };
  }

  const assignees = assigneeRows.flatMap((row) =>
    row.user === null
      ? []
      : [{ userId: row.user.id, name: row.user.name, role: row.role }],
  );
  const links = linkRows.map((row) => {
    const linked =
      row.sourceEntityId === taskId ? row.targetEntity : row.sourceEntity;
    return {
      linkId: row.id,
      linkType: row.linkType,
      direction: row.sourceEntityId === taskId ? "outgoing" : "incoming",
      entity: {
        id: linked?.id ?? null,
        name: linked?.name ?? null,
        kind: linked?.kind ?? null,
      },
    };
  });

  return {
    ok: true,
    value: {
      taskId: taskRow.id,
      name: taskRow.name,
      status: taskRow.status,
      priority: taskRow.priority,
      itemType: taskRow.listItemType ?? "task",
      dueDate: taskRow.dueDate,
      startAt: taskRow.startAt?.toISOString() ?? null,
      endAt: taskRow.endAt?.toISOString() ?? null,
      location: taskRow.location,
      agendaKind: taskRow.agendaKind,
      assignees,
      links,
      linksTotal,
    },
  };
};

// --- save_task ----------------------------------------------------------

const saveTaskArgsSchema = nullAsAbsent(
  v.pipe(
    v.strictObject({
      task_id: v.optional(
        entityIdInputSchema("Task entity ID to update; omit to create"),
      ),
      matter_id: v.optional(
        uuidInputSchema(
          "Matter ID to create the task in; required when creating.",
        ),
      ),
      name: v.optional(
        v.pipe(
          taskNameSchema,
          v.description("Task name; use an empty string when unnamed"),
        ),
      ),
      status: v.optional(
        v.pipe(v.picklist(TASK_STATUSES), v.description("Task status")),
      ),
      priority: v.optional(
        v.pipe(v.picklist(ENTITY_PRIORITIES), v.description("Task priority")),
      ),
      item_type: v.optional(
        v.pipe(
          v.picklist(LIST_ITEM_TYPES),
          v.description("What the List item represents"),
        ),
      ),
      list_id: v.optional(
        uuidInputSchema("List ID to create the item in (creating only)"),
      ),
      list_section_id: v.optional(
        uuidInputSchema(
          "Section of list_id to create the item under (creating only)",
        ),
      ),
      description: v.optional(
        v.pipe(
          taskDescriptionSchema,
          v.description("Description for creation in list_id"),
        ),
      ),
      occurred_on: v.optional(
        v.pipe(
          occurredOnSchema,
          v.description(
            "When a fact or event created in list_id happened, as precisely as it is known",
          ),
        ),
      ),
      due_date: v.optional(
        v.pipe(
          v.nullable(boundedApiDateSchema),
          v.description("Due date (ISO YYYY-MM-DD); pass null to clear"),
        ),
      ),
      workflow_reason: v.optional(
        v.pipe(
          workflowReasonSchema,
          v.description("Reason for a governed status or deadline change"),
        ),
      ),
      assignee: v.optional(
        v.pipe(
          organizationMemberSelectorSchema,
          v.description(
            "Organization member ID or email; must be able to open the matter",
          ),
        ),
      ),
      remove_assignee_user_id: v.optional(
        v.pipe(
          nonEmptyStringSchema,
          v.description("User ID to unassign from the task"),
        ),
      ),
      link_entity_id: v.optional(
        entityIdInputSchema(
          "Entity ID to link to the task (document, folder, or another task)",
        ),
      ),
      unlink_link_id: v.optional(uuidInputSchema("Entity-link ID to remove")),
    }),
    // Creating (no task_id) requires matter_id and name.
    v.forward(
      v.partialCheck(
        [["task_id"], ["matter_id"]],
        ({ task_id, matter_id }) =>
          task_id !== undefined || matter_id !== undefined,
        "matter_id is required to create a task",
      ),
      ["matter_id"],
    ),
    v.forward(
      v.partialCheck(
        [["task_id"], ["name"]],
        ({ task_id, name }) => task_id !== undefined || name !== undefined,
        "name is required to create a task",
      ),
      ["name"],
    ),
    v.partialCheck(
      [
        ["task_id"],
        ["list_id"],
        ["list_section_id"],
        ["description"],
        ["occurred_on"],
      ],
      ({ task_id, list_id, list_section_id, description, occurred_on }) =>
        task_id === undefined ||
        (list_id === undefined &&
          list_section_id === undefined &&
          description === undefined &&
          occurred_on === undefined),
      "list_id, list_section_id, description and occurred_on apply only when creating a task",
    ),
    v.forward(
      v.partialCheck(
        [["list_id"], ["list_section_id"]],
        ({ list_id, list_section_id }) =>
          list_section_id === undefined || list_id !== undefined,
        "list_section_id requires list_id",
      ),
      ["list_section_id"],
    ),
    v.forward(
      v.partialCheck(
        [["list_id"], ["description"]],
        ({ list_id, description }) =>
          description === undefined || list_id !== undefined,
        "description requires list_id",
      ),
      ["description"],
    ),
    v.forward(
      v.partialCheck(
        [["list_id"], ["occurred_on"]],
        ({ list_id, occurred_on }) =>
          occurred_on === undefined || list_id !== undefined,
        "occurred_on requires list_id",
      ),
      ["occurred_on"],
    ),
    // Assignee/link operations and matter_id only apply to an existing task.
    v.partialCheck(
      [
        ["task_id"],
        ["assignee"],
        ["remove_assignee_user_id"],
        ["link_entity_id"],
        ["unlink_link_id"],
        ["matter_id"],
      ],
      (i) =>
        i.task_id !== undefined ||
        (i.remove_assignee_user_id === undefined &&
          i.link_entity_id === undefined &&
          i.unlink_link_id === undefined),
      "assignee and link changes require task_id (they apply to an existing task)",
    ),
    v.partialCheck(
      [["task_id"], ["status"], ["due_date"], ["workflow_reason"]],
      (i) =>
        i.workflow_reason === undefined ||
        (i.task_id !== undefined &&
          (i.status !== undefined || i.due_date !== undefined)),
      "workflow_reason only applies to status or due_date updates",
    ),
    // An update must request at least one action.
    v.partialCheck(
      [
        ["task_id"],
        ["name"],
        ["status"],
        ["priority"],
        ["item_type"],
        ["due_date"],
        ["workflow_reason"],
        ["assignee"],
        ["remove_assignee_user_id"],
        ["link_entity_id"],
        ["unlink_link_id"],
      ],
      (i) =>
        i.task_id === undefined ||
        i.name !== undefined ||
        i.status !== undefined ||
        i.priority !== undefined ||
        i.item_type !== undefined ||
        i.due_date !== undefined ||
        i.assignee !== undefined ||
        i.remove_assignee_user_id !== undefined ||
        i.link_entity_id !== undefined ||
        i.unlink_link_id !== undefined,
      "Provide at least one change to the task",
    ),
  ),
);

const resolveOrganizationMember = async (
  context: McpRequestResources,
  selector: string,
): Promise<string | null> => {
  const row = await context.scopedDb((tx) =>
    tx
      .select({ userId: member.userId })
      .from(member)
      .innerJoin(user, eq(member.userId, user.id))
      .where(
        and(
          eq(member.organizationId, context.organizationId),
          or(
            eq(member.userId, selector),
            emailColumnMatches(user.email, normalizeEmail(selector)),
          ),
        ),
      )
      .limit(1),
  );
  return row.at(0)?.userId ?? null;
};

/**
 * Validate a save_task link_entity_id target: not the task itself, exists in
 * the matter with a linkable kind, not itself a read-only task, and not
 * already linked to the task in either direction. Mirrors every rejection in
 * entity-links-create.ts. Returns an error result, or null when valid.
 */
const validateLinkTarget = async ({
  context,
  linkEntityId,
  taskId,
  workspaceId,
}: {
  context: McpRequestResources;
  linkEntityId: string;
  taskId: SafeId<"entity">;
  workspaceId: SafeId<"workspace">;
}): Promise<ReturnType<typeof errorResult> | null> => {
  const linkTargetId = brandPersistedEntityId(linkEntityId);
  if (linkTargetId === taskId) {
    return errorResult("Cannot link an entity to itself");
  }
  const target = await context.scopedDb((tx) =>
    tx.query.entities.findFirst({
      where: { id: { eq: linkTargetId }, workspaceId: { eq: workspaceId } },
      columns: { kind: true, readOnly: true },
    }),
  );
  if (!target) {
    return notFoundResult("Link target entity not found in this matter");
  }
  if (!includes(LINKABLE_ENTITY_KINDS, target.kind)) {
    return errorResult("Link target must be a document, folder, or task");
  }
  if (target.kind === "task" && target.readOnly) {
    return errorResult("Task is read-only");
  }
  // One query for both directions; a single scopedDb client must not run
  // concurrent queries (see the serialized task-detail reads above).
  const existingLink = await context.scopedDb((tx) =>
    tx.query.entityLinks.findFirst({
      where: {
        workspaceId: { eq: workspaceId },
        OR: [
          {
            sourceEntityId: { eq: taskId },
            targetEntityId: { eq: linkTargetId },
          },
          {
            sourceEntityId: { eq: linkTargetId },
            targetEntityId: { eq: taskId },
          },
        ],
      },
      columns: { id: true },
    }),
  );
  if (existingLink) {
    return errorResult("A link between these entities already exists");
  }
  return null;
};

/**
 * Validate a save_task unlink_link_id target: exists in the matter, belongs
 * to this task, and the entity on the other end of the link is not itself a
 * read-only task. Mirrors every rejection in entity-links-delete.ts. Returns
 * an error result, or null when valid.
 */
const validateUnlinkTarget = async ({
  context,
  taskId,
  unlinkLinkId,
  workspaceId,
}: {
  context: McpRequestResources;
  taskId: SafeId<"entity">;
  unlinkLinkId: string;
  workspaceId: SafeId<"workspace">;
}): Promise<ReturnType<typeof errorResult> | null> => {
  const linkId = brandPersistedEntityLinkId(unlinkLinkId);
  const link = await context.scopedDb((tx) =>
    tx.query.entityLinks.findFirst({
      where: { id: { eq: linkId }, workspaceId: { eq: workspaceId } },
      columns: { sourceEntityId: true, targetEntityId: true },
      with: {
        sourceEntity: { columns: { kind: true, readOnly: true } },
        targetEntity: { columns: { kind: true, readOnly: true } },
      },
    }),
  );
  if (!link) {
    return notFoundResult("Entity-link not found in this matter");
  }
  if (link.sourceEntityId !== taskId && link.targetEntityId !== taskId) {
    return errorResult("unlink_link_id does not belong to this task");
  }
  // The task side is already covered by the read-only check in
  // validateSaveTaskTargets; the other side of the link can also be a
  // read-only task, which deleteEntityLinkHandler rejects on too.
  const other =
    link.sourceEntityId === taskId ? link.targetEntity : link.sourceEntity;
  if (other?.kind === "task" && other.readOnly) {
    return errorResult("Task is read-only");
  }
  return null;
};

/**
 * Validate every failure-capable save_task target up front so no partial
 * mutation can commit before a later step fails. Covers the matter_id/task_id
 * pairing; the task's own read-only state, which every assignee and link
 * handler rejects on; the link target (via validateLinkTarget); assignee
 * membership; and the unlink target (via validateUnlinkTarget). Mirrors every
 * rejection in entity-links-create.ts, entity-links-delete.ts,
 * assignees-add.ts, and assignees-remove.ts so they surface before any of the
 * five backing handlers run. Not transactional: a target could change kind,
 * membership, read-only state, or existence between this check and the
 * mutation (an accepted TOCTOU window); this only removes the common
 * partial-failure mode. Returns an error result, or null when valid.
 */
const validateSaveTaskTargets = async ({
  context,
  input,
  taskId,
  workspaceId,
}: {
  context: McpRequestResources;
  input: v.InferOutput<typeof saveTaskArgsSchema>;
  taskId: SafeId<"entity">;
  workspaceId: SafeId<"workspace">;
}): Promise<ReturnType<typeof errorResult> | null> => {
  // matter_id is optional on update; when given it must name the task's matter.
  if (input.matter_id !== undefined && input.matter_id !== workspaceId) {
    return errorResult("task_id does not belong to matter_id");
  }

  // Every assignee/link handler rejects once the task itself is read-only
  // (e.g. a task imported from an external agenda source). Field-only edits
  // are validated atomically inside updateTaskHandler itself, so they do not
  // need a duplicate check here.
  if (
    input.remove_assignee_user_id !== undefined ||
    input.link_entity_id !== undefined ||
    input.unlink_link_id !== undefined
  ) {
    const task = await context.scopedDb((tx) =>
      tx.query.entities.findFirst({
        where: { id: { eq: taskId }, workspaceId: { eq: workspaceId } },
        columns: { readOnly: true },
      }),
    );
    if (task?.readOnly) {
      return errorResult("Task is read-only");
    }
  }

  if (input.link_entity_id !== undefined) {
    const linkError = await validateLinkTarget({
      context,
      linkEntityId: input.link_entity_id,
      taskId,
      workspaceId,
    });
    if (linkError) {
      return linkError;
    }
  }

  if (input.unlink_link_id !== undefined) {
    const unlinkError = await validateUnlinkTarget({
      context,
      taskId,
      unlinkLinkId: input.unlink_link_id,
      workspaceId,
    });
    if (unlinkError) {
      return unlinkError;
    }
  }

  return null;
};

const SAVE_TASK_CREATE_KEY = "mcp.handleSaveTaskTool.created_error";

const handleCreateTask = async ({
  context,
  input,
}: {
  context: AuthorizedMcpRequestContext;
  input: v.InferOutput<typeof saveTaskArgsSchema>;
}) => {
  if (!hasEffectiveAuthority(context, { entity: ["create"] })) {
    return errorResult("Forbidden");
  }
  const workspaceId = ensureActiveWorkspace({
    context,
    workspaceId: input.matter_id ?? "",
  });
  if (typeof workspaceId !== "string") {
    return workspaceId;
  }
  const assigneeUserId =
    input.assignee === undefined
      ? null
      : await resolveOrganizationMember(context, input.assignee);
  if (input.assignee !== undefined && assigneeUserId === null) {
    return notFoundResult("Organization member not found for assignee");
  }
  const created = await Result.gen(() =>
    createTaskEntityHandler({
      safeDb: context.safeDb,
      workspaceId,
      userId: context.userId,
      recordAuditEvent: bindWorkspaceRecorder(context, workspaceId),
      body: {
        name: input.name ?? "",
        ...(input.item_type === undefined
          ? {}
          : { listItemType: input.item_type }),
        ...(input.status === undefined ? {} : { status: input.status }),
        ...(input.priority === undefined ? {} : { priority: input.priority }),
        ...(input.due_date === undefined ? {} : { dueDate: input.due_date }),
        ...(input.list_id === undefined
          ? {}
          : { listId: brandPersistedLegalListId(input.list_id) }),
        ...(input.list_section_id === undefined
          ? {}
          : {
              listSectionId: brandPersistedLegalListSectionId(
                input.list_section_id,
              ),
            }),
        ...(input.description === undefined
          ? {}
          : { listDescription: input.description }),
        ...(input.occurred_on === undefined
          ? {}
          : { occurredOn: input.occurred_on }),
        ...(assigneeUserId === null
          ? {}
          : { assigneeIds: [brandPersistedUserId(assigneeUserId)] }),
      },
    }),
  );
  if (Result.isError(created)) {
    return internalFailureResult(created.error, SAVE_TASK_CREATE_KEY);
  }
  const payload = projectionPayload(SAVE_TASK_PROJECTION, {
    taskId: created.value.entityId,
  });
  return toolDataResult<
    v.InferInput<typeof SAVE_TASK_PROJECTION>,
    typeof payload
  >(payload);
};

const handleSaveTaskTool: TypedMcpToolHandler<
  v.InferInput<typeof SAVE_TASK_PROJECTION>
> = async ({ args, context }) => {
  const parsed = v.safeParse(saveTaskArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  const input = parsed.output;

  if (input.task_id === undefined) {
    return await handleCreateTask({ context, input });
  }

  if (!hasEffectiveAuthority(context, { entity: ["update"] })) {
    return errorResult("Forbidden");
  }
  const taskId = brandPersistedEntityId(input.task_id);
  const owner = await resolveTaskWorkspace({ context, taskId });
  if (owner.status === "wrong-kind") {
    return errorResult("Not a task entity");
  }
  if (owner.status !== "ok") {
    return notFoundResult("Not found");
  }
  const workspaceId = owner.workspaceId;
  const active = ensureActiveWorkspace({ context, workspaceId });
  if (typeof active !== "string") {
    return active;
  }
  const recordAuditEvent = bindWorkspaceRecorder(context, workspaceId);
  const assigneeUserId =
    input.assignee === undefined
      ? null
      : await resolveOrganizationMember(context, input.assignee);
  if (input.assignee !== undefined && assigneeUserId === null) {
    return notFoundResult("Organization member not found for assignee");
  }
  const targetError = await validateSaveTaskTargets({
    context,
    input,
    taskId,
    workspaceId,
  });
  if (targetError) {
    return targetError;
  }

  const hasTaskUpdate =
    input.name !== undefined ||
    input.status !== undefined ||
    input.priority !== undefined ||
    input.item_type !== undefined ||
    input.due_date !== undefined ||
    input.workflow_reason !== undefined;
  const completionNotices: FlowRunCompletionNotice[] = [];
  const saveTaskAndAssignee = async function* (safeDb: SafeDb) {
    if (hasTaskUpdate) {
      const updated = yield* updateTaskHandler({
        safeDb,
        workspaceId,
        userId: context.userId,
        recordAuditEvent,
        // Standalone decisions commit before later field updates, so their notices must survive a later refusal.
        decideGate:
          assigneeUserId === null
            ? decideGateForTask
            : async (options) =>
                await decideGateForTask(options, {
                  notifyRunCompleted: (notice) => {
                    completionNotices.push(notice);
                  },
                }),
        body: {
          taskId,
          ...(input.name === undefined ? {} : { name: input.name }),
          ...(input.status === undefined ? {} : { status: input.status }),
          ...(input.priority === undefined ? {} : { priority: input.priority }),
          ...(input.item_type === undefined
            ? {}
            : { listItemType: input.item_type }),
          ...(input.due_date === undefined ? {} : { dueDate: input.due_date }),
          ...(input.workflow_reason === undefined
            ? {}
            : { workflowReason: input.workflow_reason }),
        },
      });
      if (updated.isErr()) {
        return updated;
      }
    }
    if (assigneeUserId !== null) {
      return yield* addAssigneeHandler({
        actorUserId: context.userId,
        recordAuditEvent,
        safeDb,
        workspaceId,
        body: { taskId, userId: brandPersistedUserId(assigneeUserId) },
      });
    }
    return Result.ok(undefined);
  };

  const saved =
    hasTaskUpdate && assigneeUserId !== null
      ? // The combined write's effects wait for its one COMMIT.
        await abortableTx(context.safeDb, async (tx) => {
          const result = await Result.gen(() =>
            saveTaskAndAssignee(safeDbFromScoped(async (run) => await run(tx))),
          );
          if (result.isErr()) {
            abortTransaction(result.error);
          }
          return result.value;
        })
      : await Result.gen(() => saveTaskAndAssignee(context.safeDb));
  if (saved.isErr()) {
    return internalFailureResult(
      saved.error,
      "mcp.handleSaveTaskTool.updated_and_assigned_error",
    );
  }

  // The owner connection files notices only after the combined write commits and releases its locks.
  await Promise.all(
    completionNotices.map(
      async (notice) =>
        await notifyFlowRunActorOfCompletion(notice).catch(
          createErrorCapture(
            handlerErrorContext(
              "handleSaveTaskTool.notifyFlowRunActorOfCompletion",
            ),
          ),
        ),
    ),
  );

  if (input.remove_assignee_user_id !== undefined) {
    const userId = brandPersistedUserId(input.remove_assignee_user_id);
    const removed = await Result.gen(() =>
      removeAssigneeHandler({
        safeDb: context.safeDb,
        workspaceId,
        recordAuditEvent,
        body: { taskId, userId },
      }),
    );
    if (Result.isError(removed)) {
      return internalFailureResult(
        removed.error,
        "mcp.handleSaveTaskTool.removed_error",
      );
    }
  }

  if (input.link_entity_id !== undefined) {
    const targetEntityId = brandPersistedEntityId(input.link_entity_id);
    const linked = await Result.gen(() =>
      createEntityLinkHandler({
        safeDb: context.safeDb,
        workspaceId,
        recordAuditEvent,
        body: {
          source: resourceRef({ type: RESOURCE_TYPE.ENTITY, id: taskId }),
          target: resourceRef({
            type: RESOURCE_TYPE.ENTITY,
            id: targetEntityId,
          }),
        },
      }),
    );
    if (Result.isError(linked)) {
      return internalFailureResult(
        linked.error,
        "mcp.handleSaveTaskTool.linked_error",
      );
    }
  }

  if (input.unlink_link_id !== undefined) {
    const linkId = brandPersistedEntityLinkId(input.unlink_link_id);
    const unlinked = await Result.gen(() =>
      deleteEntityLinkHandler({
        safeDb: context.safeDb,
        workspaceId,
        recordAuditEvent,
        body: { linkId },
      }),
    );
    if (Result.isError(unlinked)) {
      return internalFailureResult(
        unlinked.error,
        "mcp.handleSaveTaskTool.unlinked_error",
      );
    }
  }

  return toolDataResult(
    projectionPayload(SAVE_TASK_PROJECTION, {
      taskId,
      updated: true,
    }),
  );
};

// --- delete_task --------------------------------------------------------

const deleteTaskArgsSchema = nullAsAbsent(
  v.strictObject({
    task_id: entityIdInputSchema("Task entity ID to delete"),
    confirm: v.optional(
      v.pipe(
        v.boolean(),
        v.description(
          "Must be true to run this irreversible operation. Set it only after a " +
            "human user has explicitly approved the deletion.",
        ),
      ),
    ),
  }),
);

const handleDeleteTaskTool: TypedMcpToolHandler<
  v.InferInput<typeof DELETED_TRUE_PROJECTION>
> = async ({ args, context }) => {
  if (!hasEffectiveAuthority(context, { entity: ["delete"] })) {
    return errorResult("Forbidden");
  }
  const parsed = v.safeParse(deleteTaskArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  const taskId = brandPersistedEntityId(parsed.output.task_id);
  const owner = await resolveTaskWorkspace({ context, taskId });
  if (owner.status === "wrong-kind") {
    return errorResult("Not a task entity");
  }
  if (owner.status !== "ok") {
    return notFoundResult("Not found");
  }
  const workspaceId = owner.workspaceId;
  // Same rule as save_task: an archived matter is read-only.
  const active = ensureActiveWorkspace({ context, workspaceId });
  if (typeof active !== "string") {
    return active;
  }
  const deleted = await Result.gen(() =>
    deleteEntitiesHandler({
      safeDb: context.safeDb,
      organizationId: context.organizationId,
      workspaceId,
      recordAuditEvent: bindWorkspaceRecorder(context, workspaceId),
      body: { entityIds: [taskId] },
    }),
  );
  if (Result.isError(deleted)) {
    return internalFailureResult(
      deleted.error,
      "mcp.handleDeleteTaskTool.deleted_error",
    );
  }
  return toolDataResult(
    projectionPayload(DELETED_TRUE_PROJECTION, {
      deleted: true,
    }),
  );
};

// --- link_matter_contact ------------------------------------------------

const linkMatterContactArgsSchema = nullAsAbsent(
  v.pipe(
    v.strictObject({
      matter_id: uuidInputSchema("Matter ID"),
      contact_id: v.optional(
        uuidInputSchema(
          "Contact ID: with role to link the contact, or alone to unlink it from the matter",
        ),
      ),
      role: v.optional(
        v.pipe(
          v.picklist(WORKSPACE_CONTACT_ROLES),
          v.description(
            "Party role for the linked contact; provide it only when linking",
          ),
        ),
      ),
      matter_contact_id: v.optional(
        uuidInputSchema(
          "Existing matter-contact link ID to remove, from list_matters",
        ),
      ),
    }),
    // Exactly one target selector: contact_id (link with role, or unlink the
    // contact) or matter_contact_id (unlink one specific link).
    v.partialCheck(
      [["contact_id"], ["matter_contact_id"]],
      ({ contact_id, matter_contact_id }) =>
        (contact_id === undefined) !== (matter_contact_id === undefined),
      "Provide exactly one of contact_id or matter_contact_id",
    ),
    // role selects the link operation, so it only pairs with contact_id.
    v.forward(
      v.partialCheck(
        [["contact_id"], ["role"]],
        ({ contact_id, role }) =>
          role === undefined || contact_id !== undefined,
        "role only applies when linking a contact by contact_id",
      ),
      ["role"],
    ),
  ),
);

/**
 * Resolve the matter-contact link to remove. An explicit matter_contact_id
 * wins; otherwise the (matter, contact) row is looked up. A contact can hold
 * several roles on one matter (several rows), so contact_id alone is ambiguous
 * and the caller is told to pass matter_contact_id. Returns the resolved id
 * or an error result.
 */
const resolveUnlinkWorkspaceContactId = async ({
  contactId,
  context,
  workspaceContactId,
  workspaceId,
}: {
  contactId: string | undefined;
  context: McpRequestResources;
  workspaceContactId: string | undefined;
  workspaceId: SafeId<"workspace">;
}): Promise<SafeId<"workspaceContact"> | ReturnType<typeof errorResult>> => {
  if (workspaceContactId !== undefined) {
    return brandPersistedWorkspaceContactId(workspaceContactId);
  }
  // contact_id is guaranteed present by the schema when role is absent.
  const contact = brandPersistedContactId(contactId ?? "");
  const rows = await context.scopedDb((tx) =>
    tx.query.workspaceContacts.findMany({
      where: {
        workspaceId: { eq: workspaceId },
        contactId: { eq: contact },
      },
      columns: { id: true },
      limit: 2,
    }),
  );
  const first = rows.at(0);
  if (!first) {
    return errorResult("No matter-contact link found for that contact");
  }
  if (rows.length > 1) {
    return errorResult(
      "That contact holds multiple roles on the matter; pass matter_contact_id to remove one link",
    );
  }
  return brandPersistedWorkspaceContactId(first.id);
};

const handleLinkMatterContactTool: TypedMcpToolHandler<
  v.InferInput<typeof LINK_MATTER_CONTACT_PROJECTION>
> = async ({ args, context }) => {
  if (!hasEffectiveAuthority(context, { workspace: ["update"] })) {
    return errorResult("Forbidden");
  }

  const parsed = v.safeParse(linkMatterContactArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  const input = parsed.output;

  const workspaceId = ensureActiveWorkspace({
    context,
    workspaceId: input.matter_id,
  });
  if (typeof workspaceId !== "string") {
    return workspaceId;
  }
  const recordAuditEvent = bindWorkspaceRecorder(context, workspaceId);

  // Unlink branch: absence of role means remove an existing link.
  if (input.role === undefined) {
    const workspaceContactId = await resolveUnlinkWorkspaceContactId({
      contactId: input.contact_id,
      context,
      workspaceContactId: input.matter_contact_id,
      workspaceId,
    });
    if (typeof workspaceContactId !== "string") {
      return workspaceContactId;
    }
    const removed = await Result.gen(() =>
      deleteWorkspaceContactHandler({
        safeDb: context.safeDb,
        organizationId: context.organizationId,
        workspaceId,
        workspaceContactId,
        recordAuditEvent,
      }),
    );
    if (Result.isError(removed)) {
      return internalFailureResult(
        removed.error,
        "mcp.handleLinkMatterContactTool.removed_error",
      );
    }
    return toolDataResult(
      projectionPayload(LINK_MATTER_CONTACT_UNLINK_PROJECTION, {
        unlinked: true,
      }),
    );
  }

  // Link branch. The schema guarantees contact_id is present alongside role.
  // Bind role to a local so its narrowed (non-undefined) type survives inside
  // the handler closure.
  const role = input.role;
  const created = await Result.gen(() =>
    createWorkspaceContactHandler({
      safeDb: context.safeDb,
      organizationId: context.organizationId,
      workspaceId,
      recordAuditEvent,
      body: {
        contactId: brandPersistedContactId(input.contact_id ?? ""),
        role,
      },
    }),
  );
  if (Result.isError(created)) {
    return internalFailureResult(
      created.error,
      "mcp.handleLinkMatterContactTool.created_error",
    );
  }
  return toolDataResult(
    projectionPayload(LINK_MATTER_CONTACT_LINK_PROJECTION, {
      matterContactId: created.value.id,
    }),
  );
};

// --- tool definitions -----------------------------------------------------

const MATTER_TOOL_DEFINITIONS = [
  defineValibotMcpTool({
    consumesServices: false,
    description:
      "Create a matter (omit matter_id; name required) or update one: name, " +
      "client_id, reference, billing_reference, visibility, status " +
      "('archived'/'active'). Returns the matter ID.",
    inputSchema: saveMatterArgsSchema,
    jsonSchemaProjectionWaiver: {
      ignoreActions: ["check", "partial_check"],
      reason:
        "The cross-field create/update mode rules stay authoritative in the runtime schema; a JSON Schema client cannot express them.",
    },
    annotations: {
      title: "Save matter",
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
      readOnlyHint: false,
    },
    access: "write",
    accountAccess: "sandbox",
    permissions: {
      type: "input",
      select: {
        by: "presence",
        property: "matter_id",
        present: {
          operation: "update",
          permissions: { workspace: ["update"] },
        },
        absent: { operation: "create", permissions: { workspace: ["create"] } },
      },
    },
    anonymized: { exposure: "excluded", reason: "write" },
    name: "save_matter",
    scope: "stella:matters_write",
  }),
  defineValibotMcpTool({
    consumesServices: false,
    annotations: {
      title: "Delete matter",
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
      readOnlyHint: false,
    },
    description:
      "Permanently delete a matter with its documents, tasks, fields and " +
      "chat history; irreversible. Refused (409) when it has time, expenses " +
      "or invoices: archive it instead.",
    inputSchema: deleteMatterArgsSchema,
    access: "write",
    accountAccess: "sandbox",
    permissions: { type: "all", permissions: { workspace: ["delete"] } },
    anonymized: { exposure: "excluded", reason: "write" },
    destructiveBehavior: { type: "always" },
    name: "delete_matter",
    scope: "stella:matters_write",
  }),
  defineValibotMcpTool({
    consumesServices: false,
    annotations: {
      title: "List contacts",
      destructiveHint: false,
      readOnlyHint: true,
      openWorldHint: false,
    },
    description:
      "List or search the organization's internal contact directory. Returns " +
      "internal contact IDs accepted by read_contact, save_contact, and " +
      "link_matter_contact. Use query to search display names and type to filter " +
      "people or organizations.",
    inputSchema: listContactsArgsSchema,
    inputAbsence: {
      type: AGENT_INPUT_ABSENCE.noFilter,
    },
    access: "read",
    permissions: { type: "all", permissions: { workspace: ["read"] } },
    readClass: "tenant",
    anonymized: {
      exposure: "excluded",
      reason: "dynamic_tenant_payload",
    },
    name: "list_contacts",
    scope: "stella:read",
  }),
  defineValibotMcpTool({
    consumesServices: false,
    description:
      "Save a contact in the organization address book. Set contact_id to update; otherwise " +
      "type and display_name or name parts create it. Null clears strings except display_name.",
    inputSchema: saveContactArgsSchema,
    inputNormalization: {
      "bank_accounts[].currency": {
        kind: AGENT_INPUT_NORMALIZATION_KIND.currency,
      },
      "emails[].address": { kind: AGENT_INPUT_NORMALIZATION_KIND.email },
      "metadata.data_boxes[].id": {
        kind: AGENT_INPUT_NORMALIZATION_KIND.dataBox,
      },
      "addresses[].country": countryNormalization({
        spelling: "alpha-2",
        tool: "save_contact",
      }),
      "billing_address.country": countryNormalization({
        spelling: "alpha-2",
        tool: "save_contact",
      }),
      "nationality_codes[]": countryNormalization({
        spelling: "alpha-2",
        tool: "save_contact",
      }),
    },
    jsonSchemaProjectionWaiver: {
      ignoreActions: ["check", "partial_check"],
      reason:
        "The cross-field create/update mode rules stay authoritative in the runtime schema; a JSON Schema client cannot express them.",
    },
    annotations: {
      title: "Save contact",
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
      readOnlyHint: false,
    },
    access: "write",
    accountAccess: "sandbox",
    permissions: {
      type: "input",
      select: {
        by: "presence",
        property: "contact_id",
        present: { operation: "update", permissions: { contact: ["update"] } },
        absent: { operation: "create", permissions: { contact: ["create"] } },
      },
    },
    anonymized: { exposure: "excluded", reason: "write" },
    name: "save_contact",
    scope: "stella:contacts_write",
  }),
  defineValibotMcpTool({
    consumesServices: false,
    annotations: {
      title: "Delete contact",
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
      readOnlyHint: false,
    },
    description:
      "Permanently delete a contact from the organization address book. " +
      "Rejected while the contact is still the client of any matter. This is " +
      "irreversible.",
    inputSchema: deleteContactArgsSchema,
    access: "write",
    accountAccess: "sandbox",
    permissions: { type: "all", permissions: { contact: ["delete"] } },
    anonymized: { exposure: "excluded", reason: "write" },
    destructiveBehavior: { type: "always" },
    name: "delete_contact",
    scope: "stella:contacts_write",
  }),
  defineValibotMcpTool({
    consumesServices: true,
    annotations: {
      title: "Look up business registry",
      destructiveHint: false,
      readOnlyHint: true,
      openWorldHint: true,
    },
    description:
      "Look up a company in a public business register. Returned IDs are register IDs. " +
      "Use save_contact before read_contact.",
    inputSchema: lookupBusinessRegistryArgsSchema,
    inputAbsence: {
      legal_jurisdiction: AGENT_INPUT_ABSENCE.noFilter,
      location: AGENT_INPUT_ABSENCE.noFilter,
      "facility.city": AGENT_INPUT_ABSENCE.noFilter,
      "facility.street": AGENT_INPUT_ABSENCE.noFilter,
      "facility.cadastre": AGENT_INPUT_ABSENCE.noFilter,
      "facility.licence_type": AGENT_INPUT_ABSENCE.noFilter,
      "facility.status": AGENT_INPUT_ABSENCE.noFilter,
      "facility.min_electric_mw": AGENT_INPUT_ABSENCE.noFilter,
      "facility.max_electric_mw": AGENT_INPUT_ABSENCE.noFilter,
      "facility.min_thermal_mw": AGENT_INPUT_ABSENCE.noFilter,
      "facility.max_thermal_mw": AGENT_INPUT_ABSENCE.noFilter,
    },
    access: "read",
    permissions: { type: "all", permissions: { workspace: ["read"] } },
    readClass: "tenant",
    anonymized: { exposure: "passthrough" },
    name: "lookup_business_registry",
    scope: "stella:read",
  }),
  COURT_PROCEEDING_DEFINITION,
  defineValibotMcpTool({
    consumesServices: true,
    annotations: {
      title: "Check counterparty",
      destructiveHint: false,
      readOnlyHint: true,
      openWorldHint: true,
    },
    description:
      "Unavailable and absent results give no clearance. Sanctions clears only when " +
      "every list is fully screened and clear. Verify name and birth date. Slovak tax checks " +
      "include VAT cancellation. Read skTaxRecord and findings. Arrears match exact name and seat." +
      " The Ministry request ID documents the checked date." +
      ` ${POLISH_SANCTIONS_COVERAGE_NOTE}`,
    inputSchema: CHECK_COUNTERPARTY_ARGS_SCHEMA,
    // Left out, the check reads today in the register's own time zone.
    inputAbsence: {
      as_of: AGENT_INPUT_ABSENCE.derived,
    },
    inputNormalization: {
      check: { kind: AGENT_INPUT_NORMALIZATION_KIND.enum },
      as_of: { kind: AGENT_INPUT_NORMALIZATION_KIND.date },
      "subject.birth_date": { kind: AGENT_INPUT_NORMALIZATION_KIND.date },
      "subject.country": countryNormalization({
        spelling: "alpha-2",
        // Preserve the published spelling hints. The subject reader uses
        // SANCTIONS_COMPANY_ID_COUNTRIES for the executable country set.
        admitted: ["CZ", "SK"],
        tool: "check_counterparty",
      }),
      "subject.nationality_codes[]": countryNormalization({
        spelling: "alpha-2",
        tool: "check_counterparty",
      }),
    },
    jsonSchemaProjectionWaiver: {
      ignoreActions: ["check"],
      reason:
        "Birth-date chronology is enforced at runtime because JSON Schema cannot compare a partial date with today.",
    },
    access: "read",
    permissions: { type: "all", permissions: { workspace: ["read"] } },
    readClass: "tenant",
    anonymized: { exposure: "excluded", reason: "personal_register_data" },
    name: "check_counterparty",
    scope: "stella:read",
  }),
  defineValibotMcpTool({
    consumesServices: false,
    annotations: {
      title: "List tasks",
      destructiveHint: false,
      readOnlyHint: true,
      openWorldHint: false,
    },
    description:
      "List tasks. Omit matter_id to cover every matter you can read; filter " +
      "by status, due date, or assignee. Soonest due first, undated last. " +
      'detail "full" adds the task\'s fields, assignees, and linked entities.',
    inputSchema: listTasksArgsSchema,
    inputAbsence: {
      matter_id: AGENT_INPUT_ABSENCE.noFilter,
      status: AGENT_INPUT_ABSENCE.noFilter,
    },
    access: "read",
    permissions: { type: "all", permissions: { workspace: ["read"] } },
    readClass: "tenant",
    anonymized: {
      exposure: "anonymize",
      textFields: [
        ...deriveTextFieldPaths(TASK_LIST_TEXT_FIELD_SPECS),
        ...TASK_DETAIL_TEXT_FIELD_PATHS,
      ],
    },
    name: "list_tasks",
    scope: "stella:read",
  }),
  defineValibotMcpTool({
    consumesServices: false,
    description:
      "Create or update a task and its assignees and links. " +
      "Omit task_id to create (matter_id and name required). Pass task_id to " +
      "update name, item_type, status, priority or due_date (ISO YYYY-MM-DD; " +
      "null clears). Assign anyone who can open the matter by ID or email (assignee), or " +
      "unassign by remove_assignee_user_id. Link with link_entity_id; unlink " +
      "with unlink_link_id. Returns the task ID.",
    featureInput: {
      featureId: LEGAL_LISTS_FEATURE_ID,
      usesFeature: nativeTaskInputUsesLegalLists,
      projectInputSchema: projectNativeTaskListInput,
      unavailableDescription:
        "Create or update an ordinary task, manage its assignees and entity links. Omit task_id to create (matter_id and name required). Pass task_id to update name, status, priority or due_date, add or remove an assignee, or manage entity links. The assignee must be able to open the matter. Returns the task ID.",
    },
    inputSchema: saveTaskArgsSchema,
    jsonSchemaProjectionWaiver: {
      ignoreActions: ["trim", "partial_check"],
      reason:
        "Trimming is server-side normalization, and the create/update field rules stay authoritative in the runtime schema.",
    },
    annotations: {
      title: "Save task",
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
      readOnlyHint: false,
    },
    access: "write",
    accountAccess: "sandbox",
    permissions: {
      type: "input",
      select: {
        by: "presence",
        property: "task_id",
        present: { operation: "update", permissions: { entity: ["update"] } },
        absent: { operation: "create", permissions: { entity: ["create"] } },
      },
    },
    anonymized: { exposure: "excluded", reason: "write" },
    name: "save_task",
    scope: "stella:matters_write",
  }),
  defineValibotMcpTool({
    consumesServices: false,
    annotations: {
      title: "Delete task",
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
      readOnlyHint: false,
    },
    description:
      "Permanently delete a task from its matter, together with its links, " +
      "assignees and audit-visible field values. Refused while the matter is " +
      "archived. This is irreversible.",
    inputSchema: deleteTaskArgsSchema,
    access: "write",
    accountAccess: "sandbox",
    permissions: { type: "all", permissions: { entity: ["delete"] } },
    anonymized: { exposure: "excluded", reason: "write" },
    destructiveBehavior: { type: "always" },
    name: "delete_task",
    scope: "stella:matters_write",
  }),
  defineValibotMcpTool({
    consumesServices: false,
    description:
      "Link a contact to a matter in a party role (opposing party/counsel, " +
      "co-counsel, witness, expert witness, third party, judge, mediator, or " +
      "other), or remove such a link. Pass contact_id with role to link. To " +
      "unlink, pass matter_contact_id (precise, from list_matters) " +
      "or contact_id alone; contact_id alone is rejected when the contact " +
      "holds several roles on the matter. At the contact limit, unlink an existing " +
      "matter_contact_id (without role) before linking another contact.",
    inputSchema: linkMatterContactArgsSchema,
    jsonSchemaProjectionWaiver: {
      ignoreActions: ["partial_check"],
      reason:
        "The exactly-one-target-selector rule stays authoritative in the runtime schema; a JSON Schema client cannot express it.",
    },
    annotations: {
      title: "Link contact to matter",
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
      readOnlyHint: false,
    },
    access: "write",
    accountAccess: "sandbox",
    permissions: { type: "all", permissions: { workspace: ["update"] } },
    anonymized: { exposure: "excluded", reason: "write" },
    name: "link_matter_contact",
    scope: "stella:matters_write",
  }),
] as const satisfies readonly McpToolDefinition[];

export const MATTER_TOOL_HANDLERS = {
  save_matter: handleSaveMatterTool,
  delete_matter: handleDeleteMatterTool,
  list_contacts: handleListContactsTool,
  save_contact: handleSaveContactTool,
  delete_contact: handleDeleteContactTool,
  lookup_business_registry: handleLookupBusinessRegistryTool,
  lookup_court_proceeding: handleCourtProceedingTool,
  check_counterparty: handleCheckCounterpartyTool,
  list_tasks: handleListTasksTool,
  save_task: handleSaveTaskTool,
  delete_task: handleDeleteTaskTool,
  link_matter_contact: handleLinkMatterContactTool,
} satisfies Record<
  (typeof MATTER_TOOL_DEFINITIONS)[number]["name"],
  McpToolHandler
>;

export const MATTER_TOOL_SET = defineMcpToolSet(
  MATTER_TOOL_DEFINITIONS,
  MATTER_TOOL_HANDLERS,
  {
    delete_contact: defineChatProjectionMcpToolOutput(DELETED_TRUE_PROJECTION),
    delete_matter: defineChatProjectionMcpToolOutput(DELETED_TRUE_PROJECTION),
    delete_task: defineChatProjectionMcpToolOutput(DELETED_TRUE_PROJECTION),
    link_matter_contact: defineChatProjectionMcpToolOutput(
      LINK_MATTER_CONTACT_PROJECTION,
    ),
    list_contacts: defineChatProjectionMcpToolOutput(LIST_CONTACTS_PROJECTION),
    list_tasks: defineChatProjectionMcpToolOutput(LIST_TASKS_PROJECTION),
    lookup_business_registry: defineChatProjectionMcpToolOutput(
      LOOKUP_BUSINESS_REGISTRY_PROJECTION,
    ),
    lookup_court_proceeding: defineMcpToolOutput(COURT_PROCEEDING_OUTPUT),
    check_counterparty: defineChatProjectionMcpToolOutput(
      CHECK_COUNTERPARTY_PROJECTION,
    ),
    save_contact: defineChatProjectionMcpToolOutput(SAVE_CONTACT_PROJECTION),
    save_matter: defineChatProjectionMcpToolOutput(SAVE_MATTER_PROJECTION),
    save_task: defineChatProjectionMcpToolOutput(SAVE_TASK_PROJECTION),
  },
);
