import { panic, Result } from "better-result";
import { and, asc, eq, gt, gte, inArray, lte, or, sql } from "drizzle-orm";
import { EmptyFilter } from "drizzle-orm/relations";
import * as v from "valibot";

import { AGENT_INPUT_ABSENCE } from "@stll/agent-input";
import {
  NUMBER_SERIES_DOCUMENT_TYPES,
  TIME_ENTRY_STATUSES,
} from "@stll/api-contract";
import {
  BILLING_CODE_MAX_LENGTH,
  TIME_ENTRY_BILLABLE_DEFAULT,
} from "@stll/api-contract/billing";
import {
  billingCodeInputSchema,
  boundedApiDateSchema,
  ianaTimeZoneIdSchema,
  narrativeLanguageTagSchema,
  nonEmptyStringSchema,
  positiveIntegerSchema,
  timeEntryInvoiceNarrativeSchema,
  timeEntryNarrativeInputSchema,
} from "@stll/api-contract/domain-schemas";
import { BILLING_MATTER_READ_PERMISSION, roles } from "@stll/permissions";

import { member, user } from "@/api/db/auth-schema";
import {
  entityContextId,
  entityContextReference,
} from "@/api/db/entity-feature-policies";
import { lifecycleIs } from "@/api/db/literal-comparison";
import { allOf } from "@/api/db/predicates";
import { invoices, timeEntries } from "@/api/db/schema";
import { deleteTimeEntryHandler } from "@/api/handlers/time-entries/delete";
import { updateTimeEntryHandler } from "@/api/handlers/time-entries/update";
import { readOrgEntitlementHandler } from "@/api/handlers/usage/entitlement/get";
import { TIME_ENTRY_VISIBILITY } from "@/api/lib/billing-constants";
import { advanceDeductionViews } from "@/api/lib/billing/invoice-advance-deductions";
import { INVOICE_DETAIL_RELATIONS } from "@/api/lib/billing/invoice-detail";
import { readInvoiceTotals } from "@/api/lib/billing/invoice-lines";
import {
  INVOICE_CREDITED_AMOUNT_EXTRA,
  invoiceCreditedAmountSql,
  invoicePaidAmountSql,
  invoicePaymentAmounts,
  paidAmountOf,
} from "@/api/lib/billing/invoice-payments";
import {
  invoiceInMatter,
  invoiceMatterShare,
  invoiceTouchesMatter,
  invoiceWithinMatterAllowlist,
} from "@/api/lib/billing/invoice-scope";
import { resolveRate } from "@/api/lib/billing/rates";
import { createTimeEntryHandler } from "@/api/lib/billing/time-entry-insert";
import type { SafeId } from "@/api/lib/branded-types";
import {
  DELETE_TIME_ENTRY_PROJECTION,
  GET_USAGE_PROJECTION,
  LIST_INVOICES_PROJECTION,
  LIST_TIME_ENTRIES_PROJECTION,
  RESOLVE_RATE_PROJECTION,
  SAVE_TIME_ENTRY_PROJECTION,
} from "@/api/lib/chat/projections";
import { createTimestampIdCursorCodec } from "@/api/lib/db-pagination";
import {
  createCursorPage,
  decodePaginationCursor,
  encodePaginationCursor,
  isDateOnlyPaginationCursorPart,
  isUuidPaginationCursorPart,
} from "@/api/lib/pagination";
import { projectionPayload } from "@/api/lib/projection-totality";
import { normalizeTenantPageLimit } from "@/api/lib/rate-limit/action-size-limits";
import {
  brandPersistedEntityId,
  brandPersistedInvoiceId,
  brandPersistedTimeEntryId,
  brandPersistedUserId,
} from "@/api/lib/safe-id-boundaries";
import { validateOrgUserId } from "@/api/lib/validated-org-user-id";
import { getAccessibleWorkspaceId } from "@/api/mcp/context";
import {
  hasEffectiveAuthority,
  mcpMemberAuthority,
} from "@/api/mcp/effective-authority";
import {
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
  defineTextFieldSpec,
  deriveTextFieldPaths,
  nestTextFieldSpecs,
  runTextFieldSpecs,
} from "@/api/mcp/text-field-spec";
import type {
  McpTextFieldSpec,
  McpToolDefinition,
  McpToolHandler,
  TypedMcpToolHandler,
} from "@/api/mcp/tool-types";
import { defineMcpToolSet } from "@/api/mcp/tool-types";
import {
  bindWorkspaceRecorder,
  DEFAULT_LIST_LIMIT,
  ensureActiveWorkspace,
  ensureWorkspaceAccess,
  errorResult,
  internalFailureResult,
  invalidCursorResult,
  MAX_LIST_LIMIT,
  notFoundResult,
  structuredEgressPlan,
  toolDataResult,
  validationErrorResult,
} from "@/api/mcp/tool-utils";
import {
  defineChatProjectionMcpToolOutput,
  defineValibotMcpTool,
} from "@/api/mcp/valibot-tool-definition";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";

// --- list_time_entries text-field specs ---------------------------------

/** Shape `list_time_entries` redacts on both the list and detail branch. */
type TimeEntryTextItem = {
  narrative: string;
  invoiceNarrative: string | null;
  userName: string | null;
};

/**
 * The three redactable fields of one time entry, parameterized on the
 * branch's `path` prefix (`"entries[]"` vs `"entry"`), its `items` accessor
 * (a list vs a wrapped singleton), and the branch's single resolved
 * `workspaceId` (P1: the whole list/detail response shares one attribution).
 * Called once at module load (with a placeholder `workspaceId`) to derive the
 * definition's `textFields` doc list, and again per request (with the real
 * `workspaceId`) to build the actual push list.
 */
const timeEntryTextFieldSpecs = <TPayload>({
  items,
  pathPrefix,
  workspaceId,
}: {
  items: (payload: TPayload) => readonly TimeEntryTextItem[];
  pathPrefix: string;
  workspaceId: string;
}): readonly McpTextFieldSpec<TPayload>[] => [
  defineTextFieldSpec({
    path: `${pathPrefix}.narrative`,
    items,
    scope: () => workspaceId,
    read: (item) => item.narrative,
    apply: (item, value) => {
      item.narrative = value;
    },
  }),
  defineTextFieldSpec({
    path: `${pathPrefix}.invoiceNarrative`,
    items,
    scope: () => workspaceId,
    read: (item) => item.invoiceNarrative,
    apply: (item, value) => {
      item.invoiceNarrative = value;
    },
  }),
  defineTextFieldSpec({
    path: `${pathPrefix}.userName`,
    items,
    scope: () => workspaceId,
    read: (item) => item.userName,
    apply: (item, value) => {
      item.userName = value;
    },
  }),
];

const TIME_ENTRY_LIST_TEXT_FIELD_PATHS = deriveTextFieldPaths(
  timeEntryTextFieldSpecs({
    items: (payload: { entries: readonly TimeEntryTextItem[] }) =>
      payload.entries,
    pathPrefix: "entries[]",
    workspaceId: "",
  }),
);

// --- list_invoices text-field specs --------------------------------------

/** Shape `list_invoices`'s list branch redacts: one field, per item. */
type InvoiceReferenceTextItem = { reference: string | null };

const INVOICE_LIST_TEXT_FIELD_PATH = "invoices[].reference";

const invoiceListTextFieldSpecs = (
  workspaceId: string,
): readonly McpTextFieldSpec<{
  invoices: readonly InvoiceReferenceTextItem[];
}>[] => [
  defineTextFieldSpec({
    path: INVOICE_LIST_TEXT_FIELD_PATH,
    items: (payload) => payload.invoices,
    scope: () => workspaceId,
    read: (item) => item.reference,
    apply: (item, value) => {
      item.reference = value;
    },
  }),
];

type InvoiceTimeEntryTextItem = {
  workspaceId: string;
  narrative: string;
  invoiceNarrative: string | null;
  entity: { name: string } | null;
};

type InvoiceExpenseTextItem = {
  workspaceId: string;
  description: string;
  invoiceDescription: string | null;
  entity: { name: string } | null;
};

type InvoiceLineTextItem = {
  workspaceId: string;
  workspace: { name: string };
  recordedDescription: string | null;
  recordedUnit: string | null;
  description: string;
  unit: string | null;
  exemptionReason: string | null;
};

/** Buyer as it reads on the document: every field is authored text. */
const INVOICE_BUYER_TEXT_FIELDS = ["buyerName", "buyerCountry"] as const;

/**
 * What identifies the buyer however it is worded: a bare number or one line of
 * an address gives the anonymizer nothing to recognize it by, so an anonymized
 * answer leaves these out.
 */
const WITHHELD_INVOICE_BUYER = {
  buyerRegistrationId: null,
  buyerVatId: null,
  buyerAddressLine1: null,
  buyerAddressLine2: null,
  buyerCity: null,
  buyerPostalCode: null,
};

type InvoiceBuyerTextField = (typeof INVOICE_BUYER_TEXT_FIELDS)[number];

/** Full shape `list_invoices`'s detail branch redacts, one invoice deep. */
type InvoiceDetailTextPayload = {
  invoice: Record<InvoiceBuyerTextField, string | null> & {
    reference: string | null;
    notes: string | null;
    timeEntries: readonly InvoiceTimeEntryTextItem[];
    expenses: readonly InvoiceExpenseTextItem[];
    lines: readonly InvoiceLineTextItem[];
  };
};

/**
 * Every redactable field on one invoice detail response: the invoice's own
 * reference/notes and buyer details (P1: constant `workspaceId`, single item),
 * plus its nested time-entry and expense line items (each with its own
 * narrative/description pair and the linked entity's name) and its lines.
 */
const invoiceDetailTextFieldSpecs = (
  workspaceId: string,
): readonly McpTextFieldSpec<InvoiceDetailTextPayload>[] => [
  defineTextFieldSpec({
    path: "invoice.reference",
    items: (payload) => [payload.invoice],
    scope: () => workspaceId,
    read: (item) => item.reference,
    apply: (item, value) => {
      item.reference = value;
    },
  }),
  defineTextFieldSpec({
    path: "invoice.notes",
    items: (payload) => [payload.invoice],
    scope: () => workspaceId,
    read: (item) => item.notes,
    apply: (item, value) => {
      item.notes = value;
    },
  }),
  ...INVOICE_BUYER_TEXT_FIELDS.map((field) =>
    defineTextFieldSpec({
      path: `invoice.${field}`,
      items: (payload: InvoiceDetailTextPayload) => [payload.invoice],
      scope: () => workspaceId,
      read: (item: InvoiceDetailTextPayload["invoice"]) => item[field],
      apply: (item: InvoiceDetailTextPayload["invoice"], value) => {
        item[field] = value;
      },
    }),
  ),
  defineTextFieldSpec({
    path: "invoice.timeEntries[].narrative",
    items: (payload) => payload.invoice.timeEntries,
    scope: (item) => item.workspaceId,
    read: (item) => item.narrative,
    apply: (item, value) => {
      item.narrative = value;
    },
  }),
  defineTextFieldSpec({
    path: "invoice.timeEntries[].invoiceNarrative",
    items: (payload) => payload.invoice.timeEntries,
    scope: (item) => item.workspaceId,
    read: (item) => item.invoiceNarrative,
    apply: (item, value) => {
      item.invoiceNarrative = value;
    },
  }),
  defineTextFieldSpec({
    path: "invoice.timeEntries[].entity.name",
    items: (payload) =>
      payload.invoice.timeEntries.filter(
        (
          item,
        ): item is InvoiceTimeEntryTextItem & { entity: { name: string } } =>
          item.entity !== null,
      ),
    scope: (item) => item.workspaceId,
    read: (item) => item.entity.name,
    apply: (item, value) => {
      item.entity.name = value;
    },
  }),
  defineTextFieldSpec({
    path: "invoice.expenses[].description",
    items: (payload) => payload.invoice.expenses,
    scope: (item) => item.workspaceId,
    read: (item) => item.description,
    apply: (item, value) => {
      item.description = value;
    },
  }),
  defineTextFieldSpec({
    path: "invoice.expenses[].invoiceDescription",
    items: (payload) => payload.invoice.expenses,
    scope: (item) => item.workspaceId,
    read: (item) => item.invoiceDescription,
    apply: (item, value) => {
      item.invoiceDescription = value;
    },
  }),
  defineTextFieldSpec({
    path: "invoice.expenses[].entity.name",
    items: (payload) =>
      payload.invoice.expenses.filter(
        (item): item is InvoiceExpenseTextItem & { entity: { name: string } } =>
          item.entity !== null,
      ),
    scope: (item) => item.workspaceId,
    read: (item) => item.entity.name,
    apply: (item, value) => {
      item.entity.name = value;
    },
  }),
  defineTextFieldSpec({
    path: "invoice.lines[].description",
    items: (payload) => payload.invoice.lines,
    scope: (item) => item.workspaceId,
    read: (item) => item.description,
    apply: (item, value) => {
      item.description = value;
    },
  }),
  defineTextFieldSpec({
    path: "invoice.lines[].unit",
    items: (payload) => payload.invoice.lines,
    scope: (item) => item.workspaceId,
    read: (item) => item.unit,
    apply: (item, value) => {
      item.unit = value;
    },
  }),
  ...["recordedDescription", "recordedUnit"].map((field) =>
    defineTextFieldSpec({
      path: `invoice.lines[].${field}`,
      items: (payload: InvoiceDetailTextPayload) => payload.invoice.lines,
      scope: (item: InvoiceLineTextItem) => item.workspaceId,
      read: (item: InvoiceLineTextItem) =>
        field === "recordedDescription"
          ? item.recordedDescription
          : item.recordedUnit,
      apply: (item: InvoiceLineTextItem, value) => {
        if (field === "recordedDescription") {
          item.recordedDescription = value;
        } else {
          item.recordedUnit = value;
        }
      },
    }),
  ),
  defineTextFieldSpec({
    path: "invoice.lines[].exemptionReason",
    items: (payload) => payload.invoice.lines,
    scope: (item) => item.workspaceId,
    read: (item) => item.exemptionReason,
    apply: (item, value) => {
      item.exemptionReason = value;
    },
  }),
  defineTextFieldSpec({
    path: "invoice.lines[].workspace.name",
    items: (payload: InvoiceDetailTextPayload) => payload.invoice.lines,
    scope: (item) => item.workspaceId,
    read: (item) => item.workspace.name,
    apply: (item, value) => {
      item.workspace.name = value;
    },
  }),
];

/** The detail specs above, over a page: each invoice that carries `detail`. */
const invoicePageDetailTextFieldSpecs = (
  workspaceId: string,
): McpTextFieldSpec<{
  invoices: readonly {
    detail?: InvoiceDetailTextPayload["invoice"] | undefined;
  }[];
}>[] =>
  nestTextFieldSpecs(invoiceDetailTextFieldSpecs(workspaceId), {
    path: (inner) => inner.replace(/^invoice\./u, "invoices[].detail."),
    views: (payload) =>
      payload.invoices.flatMap((invoice) =>
        invoice.detail === undefined ? [] : [{ invoice: invoice.detail }],
      ),
  });

const INVOICE_DETAIL_TEXT_FIELD_PATHS = deriveTextFieldPaths(
  invoicePageDetailTextFieldSpecs(""),
);

/** Resolve the accessible workspace that owns a time entry, or null. */
const resolveTimeEntryWorkspace = async ({
  context,
  timeEntryId,
}: {
  context: AuthorizedMcpRequestContext;
  timeEntryId: SafeId<"timeEntry">;
}): Promise<SafeId<"workspace"> | null> => {
  if (context.accessibleWorkspaceIds.length === 0) {
    return null;
  }
  const row = await context.scopedDb((tx) =>
    tx.query.timeEntries.findFirst({
      where: {
        id: { eq: timeEntryId },
        workspaceId: { in: context.accessibleWorkspaceIds },
      },
      columns: { workspaceId: true },
    }),
  );
  return row?.workspaceId ?? null;
};

/** Resolve a participating matter only inside both row and credential scope. */
const resolveInvoiceWorkspace = async ({
  context,
  invoiceId,
  matterId,
}: {
  context: AuthorizedMcpRequestContext;
  invoiceId: SafeId<"invoice">;
  matterId?: string;
}): Promise<SafeId<"workspace"> | null> => {
  if (context.accessibleWorkspaceIds.length === 0) {
    return null;
  }
  const requestedMatterId =
    matterId === undefined
      ? undefined
      : getAccessibleWorkspaceId({
          accessibleWorkspaceIdSet: context.accessibleWorkspaceIdSet,
          workspaceId: matterId,
        });
  if (requestedMatterId === null) {
    return null;
  }
  const row = await context.scopedDb((tx) =>
    tx.query.invoices.findFirst({
      where: {
        id: { eq: invoiceId },
        RAW: (table) =>
          requestedMatterId === undefined
            ? invoiceWithinMatterAllowlist(
                table,
                context.accessibleWorkspaceIds,
              )
            : sql`${invoiceWithinMatterAllowlist(table, context.accessibleWorkspaceIds)} AND ${invoiceInMatter(table, requestedMatterId)}`,
      },
      columns: { workspaceId: true, originalInvoiceId: true },
      with: {
        lines: {
          columns: { workspaceId: true },
          orderBy: { position: "asc", id: "asc" },
          limit: 1,
          where:
            requestedMatterId === undefined
              ? EmptyFilter
              : { workspaceId: { eq: requestedMatterId } },
        },
      },
    }),
  );
  if (requestedMatterId !== undefined) {
    return row === undefined ? null : requestedMatterId;
  }
  const ownMatter = row?.workspaceId ?? row?.lines.at(0)?.workspaceId;
  if (ownMatter !== undefined) {
    return ownMatter;
  }
  const originalInvoiceId = row?.originalInvoiceId;
  if (originalInvoiceId === null || originalInvoiceId === undefined) {
    return null;
  }
  // An empty credit draft inherits a participating matter from its original,
  // after both invoices pass complete row and credential authorization.
  const original = await context.scopedDb((tx) =>
    tx.query.invoices.findFirst({
      where: {
        id: { eq: originalInvoiceId },
        organizationId: { eq: context.organizationId },
        RAW: (table) =>
          invoiceWithinMatterAllowlist(table, context.accessibleWorkspaceIds),
      },
      columns: { workspaceId: true },
      with: {
        lines: {
          columns: { workspaceId: true },
          orderBy: { position: "asc", id: "asc" },
          limit: 1,
        },
      },
    }),
  );
  return original?.workspaceId ?? original?.lines.at(0)?.workspaceId ?? null;
};

/**
 * Look up display names for a set of user IDs, org-scoped. Runs as its own
 * scopedDb call so it never shares a pooled connection with the entry query.
 */
const loadUserNames = async ({
  context,
  userIds,
}: {
  context: AuthorizedMcpRequestContext;
  userIds: readonly string[];
}): Promise<Map<string, string>> => {
  if (userIds.length === 0) {
    return new Map();
  }
  const rows = await context.scopedDb((tx) =>
    tx
      .select({ id: user.id, name: user.name })
      .from(member)
      .innerJoin(user, eq(member.userId, user.id))
      .where(
        and(
          eq(member.organizationId, context.organizationId),
          inArray(member.userId, [...userIds]),
        ),
      ),
  );
  return new Map(rows.map((row) => [row.id, row.name]));
};

// --- list_time_entries --------------------------------------------------

const listTimeEntriesArgsSchema = nullAsAbsent(
  v.pipe(
    v.strictObject({
      matter_id: v.optional(uuidInputSchema("Matter to list in")),
      ids: listIdsInput(),
      detail: listDetailInput(),
      document_id: v.optional(
        v.pipe(
          v.string(),
          v.uuid(),
          v.description(
            "List only entries logged against this entity (document, folder, " +
              "or task the time is billed to)",
          ),
        ),
      ),
      user_id: v.optional(
        v.pipe(
          nonEmptyStringSchema,
          v.description("List only entries recorded by this user"),
        ),
      ),
      date_from: v.optional(
        v.pipe(
          boundedApiDateSchema,
          v.description(
            "List only entries worked on or after this ISO date (YYYY-MM-DD)",
          ),
        ),
      ),
      date_to: v.optional(
        v.pipe(
          boundedApiDateSchema,
          v.description(
            "List only entries worked on or before this ISO date (YYYY-MM-DD)",
          ),
        ),
      ),
      status: v.optional(
        v.pipe(
          v.picklist(TIME_ENTRY_STATUSES),
          v.description("List only entries with this status"),
        ),
      ),
      limit: v.optional(
        v.pipe(
          positiveIntegerSchema(MAX_LIST_LIMIT),
          v.description("Max entries to return"),
        ),
      ),
      cursor: cursorInput({
        description: "nextCursor from the previous page",
      }),
    }),
    // A list needs a workspace to scope to; a full read finds its entry's.
    v.forward(
      v.partialCheck(
        [["matter_id"], ["ids"], ["detail"]],
        ({ matter_id, ids, detail }) =>
          matter_id !== undefined || (ids !== undefined && detail === "full"),
        'Provide matter_id to list entries, or one id in ids with detail "full" to read one entry',
      ),
      ["matter_id"],
    ),
  ),
);

/** Columns list_time_entries surfaces, shared by the list and detail branches. */
const timeEntryColumns = {
  id: timeEntries.id,
  activityGroup: timeEntries.activityGroup,
  entityId: entityContextId(timeEntries.workItemId),
  entityReference: entityContextReference(timeEntries.workItemId),
  userId: timeEntries.userId,
  dateWorked: timeEntries.dateWorked,
  durationMinutes: timeEntries.durationMinutes,
  billedMinutes: timeEntries.billedMinutes,
  rateAtEntry: timeEntries.rateAtEntry,
  currency: timeEntries.currency,
  narrative: timeEntries.narrative,
  narrativeLanguage: timeEntries.narrativeLanguage,
  invoiceNarrative: timeEntries.invoiceNarrative,
  billable: timeEntries.billable,
  noCharge: timeEntries.noCharge,
  status: timeEntries.status,
};

const decodeTimeEntryPageCursor = (
  cursor: string,
): { dateWorked: string; id: SafeId<"timeEntry"> } | null => {
  const parts = decodePaginationCursor(cursor);
  const dateWorked = parts?.at(0);
  const id = parts?.at(1);
  if (
    !isDateOnlyPaginationCursorPart(dateWorked) ||
    !isUuidPaginationCursorPart(id)
  ) {
    return null;
  }
  return { dateWorked, id: brandPersistedTimeEntryId(id) };
};

const handleListTimeEntriesTool: TypedMcpToolHandler<
  v.InferInput<typeof LIST_TIME_ENTRIES_PROJECTION>
> = async ({ args, context }) => {
  if (!hasEffectiveAuthority(context, { timeEntry: ["read"] })) {
    return errorResult("Forbidden");
  }

  const parsed = v.safeParse(listTimeEntriesArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  const input = parsed.output;
  const canReadBilling = hasEffectiveAuthority(
    context,
    BILLING_MATTER_READ_PERMISSION,
  );

  const selection = resolveListSelection(input);
  if (!selection.ok) {
    return selection.refusal;
  }

  // A full read: a page of the one entry, found by its id alone.
  if (selection.full !== undefined) {
    const timeEntryId = brandPersistedTimeEntryId(selection.full);
    const workspaceId = await resolveTimeEntryWorkspace({
      context,
      timeEntryId,
    });
    if (!workspaceId) {
      return notFoundResult("Time entry not found or not accessible");
    }
    // A supplied matter_id must name the entry's own matter; otherwise an entry
    // from a different accessible matter would be returned.
    if (input.matter_id !== undefined && input.matter_id !== workspaceId) {
      return errorResult("The time entry does not belong to matter_id");
    }
    const row = await context.scopedDb((tx) =>
      tx
        .select(timeEntryColumns)
        .from(timeEntries)
        .where(
          and(
            eq(timeEntries.id, timeEntryId),
            eq(timeEntries.workspaceId, workspaceId),
          ),
        )
        .limit(1),
    );
    const entryRow = row.at(0);
    if (!entryRow) {
      return notFoundResult("Time entry not found or not accessible");
    }
    const canReview = hasEffectiveAuthority(context, {
      timeEntry: ["approve"],
    });
    if (!canReview && entryRow.userId !== context.userId) {
      return notFoundResult("Time entry not found or not accessible");
    }
    const userNames = await loadUserNames({
      context,
      userIds: entryRow.userId ? [entryRow.userId] : [],
    });
    const entry = {
      ...entryRow,
      rateAtEntry: canReadBilling ? entryRow.rateAtEntry : null,
      // A full read may be reached by the entry's id alone (no matter_id), so
      // carry the resolved owning workspace on the row itself; the chat
      // ref-mediation layer reads it to mint the entity's ref instead of
      // relying on an input arg that can be absent.
      workspaceId,
      userName: entryRow.userId
        ? (userNames.get(entryRow.userId) ?? null)
        : null,
    };
    const payload = projectionPayload(LIST_TIME_ENTRIES_PROJECTION, {
      visibility: canReview
        ? TIME_ENTRY_VISIBILITY.ALL_ENTRIES
        : TIME_ENTRY_VISIBILITY.OWN_ENTRIES,
      entries: [entry],
      nextCursor: null,
    });

    const textFields = runTextFieldSpecs(
      timeEntryTextFieldSpecs({
        items: (page: { entries: readonly TimeEntryTextItem[] }) =>
          page.entries,
        pathPrefix: "entries[]",
        workspaceId,
      }),
      payload,
    );
    return structuredEgressPlan({ payload, textFields });
  }

  // A list. matter_id is guaranteed present by the schema.
  const requestedWorkspaceId = input.matter_id ?? "";
  const workspaceId = ensureWorkspaceAccess({
    context,
    workspaceId: requestedWorkspaceId,
  });
  if (!workspaceId) {
    return notFoundResult("Matter not found or not accessible");
  }

  let boundary: { dateWorked: string; id: SafeId<"timeEntry"> } | null = null;
  if (input.cursor !== undefined) {
    boundary = decodeTimeEntryPageCursor(input.cursor);
    if (boundary === null) {
      return invalidCursorResult({ cursor: input.cursor });
    }
  }
  const limit = normalizeTenantPageLimit(input.limit ?? DEFAULT_LIST_LIMIT);
  const canReview = hasEffectiveAuthority(context, {
    timeEntry: ["approve"],
  });
  if (
    !canReview &&
    input.user_id !== undefined &&
    input.user_id !== context.userId
  ) {
    return errorResult("Forbidden");
  }

  const accessConditions = [eq(timeEntries.workspaceId, workspaceId)];
  if (input.user_id !== undefined) {
    accessConditions.push(
      eq(timeEntries.userId, brandPersistedUserId(input.user_id)),
    );
  } else if (!canReview) {
    accessConditions.push(eq(timeEntries.userId, context.userId));
  }

  const rows = await context.scopedDb((tx) =>
    tx
      .select(timeEntryColumns)
      .from(timeEntries)
      .where(
        allOf([
          ...accessConditions,
          selection.ids === undefined
            ? undefined
            : inArray(
                timeEntries.id,
                selection.ids.map((id) => brandPersistedTimeEntryId(id)),
              ),
          input.document_id === undefined
            ? undefined
            : eq(
                timeEntries.workItemId,
                brandPersistedEntityId(input.document_id),
              ),
          input.date_from === undefined
            ? undefined
            : gte(timeEntries.dateWorked, input.date_from),
          input.date_to === undefined
            ? undefined
            : lte(timeEntries.dateWorked, input.date_to),
          input.status === undefined
            ? undefined
            : lifecycleIs(timeEntries.status, input.status),
          boundary === null
            ? undefined
            : or(
                gt(timeEntries.dateWorked, boundary.dateWorked),
                and(
                  eq(timeEntries.dateWorked, boundary.dateWorked),
                  gt(timeEntries.id, boundary.id),
                ),
              ),
        ]),
      )
      .orderBy(asc(timeEntries.dateWorked), asc(timeEntries.id))
      .limit(limit + 1),
  );

  const page = createCursorPage({
    rows,
    limit,
    cursorForItem: (item) => encodePaginationCursor([item.dateWorked, item.id]),
  });

  const userIds = new Set<string>();
  for (const row of page.items) {
    if (row.userId) {
      userIds.add(row.userId);
    }
  }
  const userNames = await loadUserNames({ context, userIds: [...userIds] });

  const entries = page.items.map((row) => ({
    ...row,
    workspaceId,
    rateAtEntry: canReadBilling ? row.rateAtEntry : null,
    userName: row.userId ? (userNames.get(row.userId) ?? null) : null,
  }));

  const textFields = runTextFieldSpecs(
    timeEntryTextFieldSpecs({
      items: (payload: { entries: readonly TimeEntryTextItem[] }) =>
        payload.entries,
      pathPrefix: "entries[]",
      workspaceId,
    }),
    { entries },
  );

  return structuredEgressPlan({
    payload: projectionPayload(LIST_TIME_ENTRIES_PROJECTION, {
      visibility: canReview
        ? TIME_ENTRY_VISIBILITY.ALL_ENTRIES
        : TIME_ENTRY_VISIBILITY.OWN_ENTRIES,
      entries,
      nextCursor: page.nextCursor,
    }),
    textFields,
  });
};

// --- save_time_entry ----------------------------------------------------

const saveTimeEntryArgsSchema = nullAsAbsent(
  v.pipe(
    v.strictObject({
      time_entry_id: v.optional(
        uuidInputSchema("Time entry ID to update; omit to create"),
      ),
      matter_id: v.optional(
        uuidInputSchema(
          "Matter ID to create the entry in; required when creating.",
        ),
      ),
      document_id: v.optional(
        v.pipe(
          v.nullable(v.pipe(v.string(), v.uuid())),
          v.description(
            "Optional work item context (document, folder, or task). When " +
              "updating, moves the entry to a different entity in the same " +
              "matter; pass null to clear.",
          ),
        ),
      ),
      date_worked: v.optional(
        v.pipe(
          boundedApiDateSchema,
          v.description(
            "Date the work was done (ISO YYYY-MM-DD); required when creating",
          ),
        ),
      ),
      timezone_id: v.optional(
        v.pipe(
          ianaTimeZoneIdSchema,
          v.description(
            "IANA time zone the date_worked is interpreted in (e.g. " +
              "Europe/Prague); required when creating or changing date_worked",
          ),
        ),
      ),
      duration_minutes: v.optional(
        v.pipe(
          positiveIntegerSchema(),
          v.description(
            "Minutes worked (whole minutes); required when creating",
          ),
        ),
      ),
      narrative: v.optional(
        v.pipe(
          timeEntryNarrativeInputSchema,
          v.description("Description of the work; required when creating"),
        ),
      ),
      narrative_language: v.optional(
        v.pipe(
          v.nullable(narrativeLanguageTagSchema),
          v.description(
            "BCP-47 language tag for the narrative; pass null to clear",
          ),
        ),
      ),
      invoice_narrative: v.optional(
        v.pipe(
          v.nullable(timeEntryInvoiceNarrativeSchema),
          v.description(
            "Client-facing narrative shown on the invoice; pass null to clear. " +
              "Only valid when updating.",
          ),
        ),
      ),
      billable: v.optional(
        v.pipe(
          v.boolean(),
          v.description(
            `Billable to the client; new entries: ${TIME_ENTRY_BILLABLE_DEFAULT}`,
          ),
        ),
      ),
      no_charge: v.optional(
        v.pipe(
          v.boolean(),
          v.description(
            "Whether the entry is recorded but not charged. Only valid when updating.",
          ),
        ),
      ),
      task_code: v.optional(
        v.pipe(
          v.nullable(billingCodeInputSchema),
          v.description("UTBMS/LEDES task code; pass null to clear"),
        ),
      ),
      activity_code: v.optional(
        v.pipe(
          v.nullable(billingCodeInputSchema),
          v.description("UTBMS/LEDES activity code; pass null to clear"),
        ),
      ),
    }),
    // Creating (no time_entry_id) requires the full set the backing create schema
    // demands; list them in one message so a partial create is rejected up front.
    v.partialCheck(
      [
        ["time_entry_id"],
        ["matter_id"],
        ["date_worked"],
        ["timezone_id"],
        ["duration_minutes"],
        ["narrative"],
      ],
      (i) =>
        i.time_entry_id !== undefined ||
        (i.matter_id !== undefined &&
          i.date_worked !== undefined &&
          i.timezone_id !== undefined &&
          i.duration_minutes !== undefined &&
          i.narrative !== undefined),
      "Creating a time entry requires matter_id, date_worked, timezone_id, duration_minutes, and narrative",
    ),
    // matter_id names the workspace to create in; it cannot change on update.
    v.forward(
      v.partialCheck(
        [["time_entry_id"], ["matter_id"]],
        ({ time_entry_id, matter_id }) =>
          time_entry_id === undefined || matter_id === undefined,
        "matter_id applies only when creating; omit it when updating a time entry",
      ),
      ["matter_id"],
    ),
    // invoice_narrative and no_charge are update-only in the backing
    // handler, so reject them on a create.
    v.partialCheck(
      [["time_entry_id"], ["invoice_narrative"], ["no_charge"]],
      ({ time_entry_id, invoice_narrative, no_charge }) =>
        time_entry_id !== undefined ||
        (invoice_narrative === undefined && no_charge === undefined),
      "invoice_narrative and no_charge apply to an existing time entry; pass time_entry_id",
    ),
    // An update must request at least one change.
    v.partialCheck(
      [
        ["time_entry_id"],
        ["document_id"],
        ["date_worked"],
        ["duration_minutes"],
        ["narrative"],
        ["narrative_language"],
        ["invoice_narrative"],
        ["billable"],
        ["no_charge"],
        ["task_code"],
        ["activity_code"],
      ],
      (i) =>
        i.time_entry_id === undefined ||
        i.document_id !== undefined ||
        i.date_worked !== undefined ||
        i.duration_minutes !== undefined ||
        i.narrative !== undefined ||
        i.narrative_language !== undefined ||
        i.invoice_narrative !== undefined ||
        i.billable !== undefined ||
        i.no_charge !== undefined ||
        i.task_code !== undefined ||
        i.activity_code !== undefined,
      "Provide at least one change to the time entry",
    ),
  ),
);

const handleSaveTimeEntryTool: TypedMcpToolHandler<
  v.InferInput<typeof SAVE_TIME_ENTRY_PROJECTION>
> = async ({ args, context }) => {
  const parsed = v.safeParse(saveTimeEntryArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  const input = parsed.output;

  // Create branch.
  if (input.time_entry_id === undefined) {
    if (!hasEffectiveAuthority(context, { timeEntry: ["create"] })) {
      return errorResult("Forbidden");
    }
    const workspaceId = ensureActiveWorkspace({
      context,
      workspaceId: input.matter_id ?? "",
    });
    if (typeof workspaceId !== "string") {
      return workspaceId;
    }
    // Entity existence, future/too-old date, and per-workspace limit are
    // validated atomically inside createTimeEntryHandler, which also emits the
    // create audit event.
    const created = await Result.gen(() =>
      (
        context.testDependencies?.createTimeEntryHandler ??
        createTimeEntryHandler
      )({
        safeDb: context.safeDb,
        organizationId: context.organizationId,
        workspaceId,
        userId: context.userId,
        memberRole: mcpMemberAuthority(context),
        recordAuditEvent: bindWorkspaceRecorder(context, workspaceId),
        body: {
          ...(input.document_id === undefined
            ? {}
            : {
                workItemId:
                  input.document_id === null
                    ? null
                    : brandPersistedEntityId(input.document_id),
              }),
          dateWorked: input.date_worked ?? "",
          timezoneId: input.timezone_id ?? "",
          durationMinutes: input.duration_minutes ?? 0,
          narrative: input.narrative ?? "",
          ...(input.narrative_language === undefined
            ? {}
            : { narrativeLanguage: input.narrative_language }),
          ...(input.billable === undefined ? {} : { billable: input.billable }),
          ...(input.task_code === undefined
            ? {}
            : { taskCode: input.task_code }),
          ...(input.activity_code === undefined
            ? {}
            : { activityCode: input.activity_code }),
        },
      }),
    );
    if (Result.isError(created)) {
      return internalFailureResult(
        created.error,
        "mcp.handleSaveTimeEntryTool.created_error",
      );
    }
    return toolDataResult(
      projectionPayload(SAVE_TIME_ENTRY_PROJECTION, {
        timeEntryId: created.value.id,
      }),
    );
  }

  // Update branch.
  if (!hasEffectiveAuthority(context, { timeEntry: ["update"] })) {
    return errorResult("Forbidden");
  }
  const timeEntryId = brandPersistedTimeEntryId(input.time_entry_id);
  const workspaceId = await resolveTimeEntryWorkspace({ context, timeEntryId });
  if (!workspaceId) {
    return notFoundResult("Time entry not found or not accessible");
  }
  // Editing an entry in an archived matter is a write, rejected the same way
  // the HTTP time-entry routes behind the active-only workspace group are.
  const active = ensureActiveWorkspace({ context, workspaceId });
  if (typeof active !== "string") {
    return active;
  }
  // The billed/written-off guard and the target-matter existence check both run
  // atomically inside updateTimeEntryHandler, which emits the update audit diff.
  const updated = await Result.gen(() =>
    updateTimeEntryHandler({
      safeDb: context.safeDb,
      workspaceId,
      actor: {
        userId: context.userId,
        memberRole: mcpMemberAuthority(context),
      },
      recordAuditEvent: bindWorkspaceRecorder(context, workspaceId),
      body: {
        id: timeEntryId,
        ...(input.date_worked === undefined
          ? {}
          : {
              dateWorked: input.date_worked,
              ...(input.timezone_id === undefined
                ? {}
                : { timezoneId: input.timezone_id }),
            }),
        ...(input.duration_minutes === undefined
          ? {}
          : { durationMinutes: input.duration_minutes }),
        ...(input.narrative === undefined
          ? {}
          : { narrative: input.narrative }),
        ...(input.narrative_language === undefined
          ? {}
          : { narrativeLanguage: input.narrative_language }),
        ...(input.invoice_narrative === undefined
          ? {}
          : { invoiceNarrative: input.invoice_narrative }),
        ...(input.billable === undefined ? {} : { billable: input.billable }),
        ...(input.no_charge === undefined ? {} : { noCharge: input.no_charge }),
        ...(input.document_id === undefined
          ? {}
          : {
              workItemId:
                input.document_id === null
                  ? null
                  : brandPersistedEntityId(input.document_id),
            }),
        ...(input.task_code === undefined ? {} : { taskCode: input.task_code }),
        ...(input.activity_code === undefined
          ? {}
          : { activityCode: input.activity_code }),
      },
    }),
  );
  if (Result.isError(updated)) {
    return internalFailureResult(
      updated.error,
      "mcp.handleSaveTimeEntryTool.updated_error",
    );
  }
  return toolDataResult(
    projectionPayload(SAVE_TIME_ENTRY_PROJECTION, {
      timeEntryId,
      updated: true,
    }),
  );
};

// --- delete_time_entry --------------------------------------------------

const deleteTimeEntryArgsSchema = nullAsAbsent(
  v.strictObject({
    time_entry_id: uuidInputSchema("Time entry ID to delete or write off"),
    confirm: v.optional(
      v.pipe(
        v.boolean(),
        v.description(
          "Must be true to run this irreversible operation. Set it only after " +
            "a human user has explicitly approved the deletion.",
        ),
      ),
    ),
  }),
);

const handleDeleteTimeEntryTool: TypedMcpToolHandler<
  v.InferInput<typeof DELETE_TIME_ENTRY_PROJECTION>
> = async ({ args, context }) => {
  if (!hasEffectiveAuthority(context, { timeEntry: ["delete"] })) {
    return errorResult("Forbidden");
  }

  const parsed = v.safeParse(deleteTimeEntryArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }

  const timeEntryId = brandPersistedTimeEntryId(parsed.output.time_entry_id);
  const workspaceId = await resolveTimeEntryWorkspace({ context, timeEntryId });
  if (!workspaceId) {
    return notFoundResult("Time entry not found or not accessible");
  }
  const active = ensureActiveWorkspace({ context, workspaceId });
  if (typeof active !== "string") {
    return active;
  }

  const deleted = await Result.gen(() =>
    deleteTimeEntryHandler({
      safeDb: context.safeDb,
      workspaceId,
      actor: {
        userId: context.userId,
        memberRole: mcpMemberAuthority(context),
      },
      recordAuditEvent: bindWorkspaceRecorder(context, workspaceId),
      body: { id: timeEntryId },
    }),
  );
  if (Result.isError(deleted)) {
    return internalFailureResult(
      deleted.error,
      "mcp.handleDeleteTimeEntryTool.deleted_error",
    );
  }
  return toolDataResult(
    projectionPayload(DELETE_TIME_ENTRY_PROJECTION, {
      deleted: deleted.value.deleted,
    }),
  );
};

// --- resolve_rate -------------------------------------------------------

const resolveRateArgsSchema = nullAsAbsent(
  v.strictObject({
    matter_id: uuidInputSchema("Matter ID to resolve the rate in."),
    activity_code: v.optional(
      v.pipe(
        v.string(),
        v.maxLength(BILLING_CODE_MAX_LENGTH),
        v.description("Activity code to price."),
      ),
    ),
    user_id: v.pipe(
      nonEmptyStringSchema,
      v.description("User ID to resolve the rate for"),
    ),
    date: v.pipe(
      boundedApiDateSchema,
      v.description("Date to resolve the rate on (ISO YYYY-MM-DD)"),
    ),
  }),
);

const handleResolveRateTool: McpToolHandler<
  v.InferInput<typeof RESOLVE_RATE_PROJECTION>
> = async ({ args, context }) => {
  if (!hasEffectiveAuthority(context, BILLING_MATTER_READ_PERMISSION)) {
    return errorResult("Forbidden");
  }

  const parsed = v.safeParse(resolveRateArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }

  const workspaceId = ensureWorkspaceAccess({
    context,
    workspaceId: parsed.output.matter_id,
  });
  if (!workspaceId) {
    return notFoundResult("Matter not found or not accessible");
  }

  const validated = await context.safeDb(
    async (tx) =>
      await validateOrgUserId(
        tx,
        brandPersistedUserId(parsed.output.user_id),
        context.organizationId,
      ),
  );
  if (Result.isError(validated)) {
    return internalFailureResult(
      validated.error,
      "mcp.handleResolveRateTool.validated_error",
    );
  }
  if (!validated.value) {
    return errorResult("user_id is not a member of this organization");
  }
  const validatedUserId = validated.value;

  const resolved = await Result.gen(async function* () {
    const rate = yield* resolveRate({
      safeDb: context.safeDb,
      workspaceId,
      userId: validatedUserId,
      dateWorked: parsed.output.date,
      activityCode: parsed.output.activity_code,
    });
    return Result.ok(rate);
  });
  if (Result.isError(resolved)) {
    return internalFailureResult(
      resolved.error,
      "mcp.handleResolveRateTool.resolved_error",
    );
  }

  // Passthrough: only a rate amount (minor units) and currency code, no
  // tenant-authored text.
  return toolDataResult(
    resolved.value ??
      projectionPayload(RESOLVE_RATE_PROJECTION, {
        hourlyRate: null,
        currency: null,
        source: null,
      }),
  );
};

// --- list_invoices ------------------------------------------------------

const listInvoicesArgsSchema = nullAsAbsent(
  v.pipe(
    v.strictObject({
      matter_id: v.optional(uuidInputSchema("Matter to list in")),
      ids: listIdsInput(),
      detail: listDetailInput(),
      document_type: v.optional(
        v.pipe(
          v.picklist(NUMBER_SERIES_DOCUMENT_TYPES),
          v.description("List only this document type"),
        ),
      ),
      limit: v.optional(
        v.pipe(
          positiveIntegerSchema(MAX_LIST_LIMIT),
          v.description("Max invoices to return"),
        ),
      ),
      cursor: cursorInput({
        description: "nextCursor from the previous page",
      }),
    }),
    v.forward(
      v.partialCheck(
        [["matter_id"], ["ids"], ["detail"]],
        ({ matter_id, ids, detail }) =>
          matter_id !== undefined || (ids !== undefined && detail === "full"),
        'Provide matter_id to list invoices, or one id in ids with detail "full" to read one invoice',
      ),
      ["matter_id"],
    ),
  ),
);

const invoicePageCursor = createTimestampIdCursorCodec({
  column: invoices.createdAt,
  brandId: brandPersistedInvoiceId,
});

const readInvoiceDetail = async ({
  context,
  invoiceId,
  workspaceId,
}: {
  context: AuthorizedMcpRequestContext;
  invoiceId: SafeId<"invoice">;
  workspaceId: SafeId<"workspace">;
}) =>
  await context.scopedDb((tx) =>
    tx.query.invoices.findFirst({
      where: {
        id: { eq: invoiceId },
        RAW: (table) =>
          sql`${invoiceInMatter(table, workspaceId)} AND ${invoiceWithinMatterAllowlist(table, context.accessibleWorkspaceIds)}`,
      },
      extras: INVOICE_CREDITED_AMOUNT_EXTRA,
      with: INVOICE_DETAIL_RELATIONS,
    }),
  );

/** A listed line without its release stamp, always with its matter. */
const projectInvoiceLine = <
  Line extends { releasedAt: unknown; workspace: unknown },
>({
  releasedAt: _releasedAt,
  ...line
}: Line) => ({
  ...line,
  workspace:
    line.workspace ?? panic("Invoice line has no participating matter"),
});

/** One invoice as the detail branch of list_invoices returns it. */
const invoiceDetailView = (
  invoiceRow: NonNullable<Awaited<ReturnType<typeof readInvoiceDetail>>>,
  workspaceId: SafeId<"workspace">,
) => {
  const totals = readInvoiceTotals(invoiceRow);
  return {
    id: invoiceRow.id,
    // A client invoice has no owning matter; retain a participating matter
    // for invoice navigation. Source references carry their own matter.
    workspaceId,
    clientId: invoiceRow.clientId,
    invoiceNumber: invoiceRow.invoiceNumber,
    documentType: invoiceRow.documentType,
    originalInvoiceId: invoiceRow.originalInvoiceId,
    reference: invoiceRow.reference,
    status: invoiceRow.status,
    invoiceDate: invoiceRow.invoiceDate,
    taxableSupplyDate: invoiceRow.taxableSupplyDate,
    dueDate: invoiceRow.dueDate,
    currency: invoiceRow.currency,
    totalAmount: invoiceRow.totalAmount,
    ...invoicePaymentAmounts({
      totalAmount: invoiceRow.totalAmount,
      paidAmount: paidAmountOf(invoiceRow.payments),
      creditedAmount: invoiceRow.creditedAmount,
      status: invoiceRow.status,
    }),
    notes: invoiceRow.notes,
    sellerProfileId: invoiceRow.sellerProfileId,
    buyerName: invoiceRow.buyerName,
    buyerRegistrationId: invoiceRow.buyerRegistrationId,
    buyerVatId: invoiceRow.buyerVatId,
    buyerAddressLine1: invoiceRow.buyerAddressLine1,
    buyerAddressLine2: invoiceRow.buyerAddressLine2,
    buyerCity: invoiceRow.buyerCity,
    buyerPostalCode: invoiceRow.buyerPostalCode,
    buyerCountry: invoiceRow.buyerCountry,
    paidAt: invoiceRow.paidAt?.toISOString() ?? null,
    createdAt: invoiceRow.createdAt.toISOString(),
    updatedAt: invoiceRow.updatedAt.toISOString(),
    timeEntries: invoiceRow.timeEntries.map((te) => {
      const workItem = te.workItem;
      const entryWorkspaceId =
        te.workspaceId ?? panic("Invoiced time entry has no matter");
      return {
        id: te.id,
        workspaceId: entryWorkspaceId,
        entityId: te.workItemId,
        entityReference:
          te.workItemReference?.type === "available"
            ? {
                type: te.workItemReference.type,
                id: te.workItemReference.id,
                workspaceId: entryWorkspaceId,
              }
            : te.workItemReference,
        dateWorked: te.dateWorked,
        billedMinutes: te.billedMinutes,
        rateAtEntry: te.rateAtEntry,
        currency: te.currency,
        narrative: te.narrative,
        invoiceNarrative: te.invoiceNarrative,
        noCharge: te.noCharge,
        status: te.status,
        entity: workItem
          ? {
              id: workItem.id,
              name: workItem.name,
              workspaceId: entryWorkspaceId,
            }
          : null,
      };
    }),
    expenses: invoiceRow.expenses.map((ex) => {
      const entity = ex.matter;
      return {
        id: ex.id,
        workspaceId: ex.workspaceId,
        entityId: ex.matterId,
        entityReference:
          ex.matterReference?.type === "available"
            ? {
                type: ex.matterReference.type,
                id: ex.matterReference.id,
                workspaceId: ex.workspaceId,
              }
            : ex.matterReference,
        dateIncurred: ex.dateIncurred,
        amount: ex.amount,
        currency: ex.currency,
        category: ex.category,
        description: ex.description,
        invoiceDescription: ex.invoiceDescription,
        billable: ex.billable,
        markup: ex.markup,
        entity: entity
          ? { id: entity.id, name: entity.name, workspaceId: ex.workspaceId }
          : null,
      };
    }),
    lines: invoiceRow.lines.map(projectInvoiceLine),
    advanceDeductions: advanceDeductionViews(invoiceRow.advanceDeductions),
    totals,
  };
};

const handleListInvoicesTool: TypedMcpToolHandler<
  v.InferInput<typeof LIST_INVOICES_PROJECTION>
> = async ({ args, context }) => {
  if (!hasEffectiveAuthority(context, BILLING_MATTER_READ_PERMISSION)) {
    return errorResult("Forbidden");
  }

  const parsed = v.safeParse(listInvoicesArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  const input = parsed.output;

  const selection = resolveListSelection(input);
  if (!selection.ok) {
    return selection.refusal;
  }

  // A full read finds its invoice's matter by the invoice's id alone; a list
  // is of one matter, which the schema guarantees is named.
  let workspaceId: SafeId<"workspace"> | null;
  let detail: ListedInvoice["detail"];
  if (selection.full === undefined) {
    workspaceId = ensureWorkspaceAccess({
      context,
      workspaceId: input.matter_id ?? "",
    });
    if (!workspaceId) {
      return notFoundResult("Matter not found or not accessible");
    }
  } else {
    const invoiceId = brandPersistedInvoiceId(selection.full);
    workspaceId = await resolveInvoiceWorkspace({
      context,
      invoiceId,
      ...(input.matter_id === undefined ? {} : { matterId: input.matter_id }),
    });
    if (!workspaceId) {
      return notFoundResult("Invoice not found or not accessible");
    }
    const invoiceRow = await readInvoiceDetail({
      context,
      invoiceId,
      workspaceId,
    });
    if (!invoiceRow) {
      return notFoundResult("Invoice not found or not accessible");
    }
    detail = invoiceDetailView(invoiceRow, workspaceId);
  }
  const listedWorkspaceId = workspaceId;

  const cursor =
    input.cursor === undefined ? null : invoicePageCursor.decode(input.cursor);
  if (input.cursor !== undefined && cursor === null) {
    return invalidCursorResult({ cursor: input.cursor });
  }
  const limit = normalizeTenantPageLimit(input.limit ?? DEFAULT_LIST_LIMIT);

  const rows = await context.scopedDb((tx) =>
    tx
      .select({
        id: invoices.id,
        clientId: invoices.clientId,
        matterShare: invoiceMatterShare(invoices, listedWorkspaceId),
        invoiceNumber: invoices.invoiceNumber,
        documentType: invoices.documentType,
        originalInvoiceId: invoices.originalInvoiceId,
        reference: invoices.reference,
        status: invoices.status,
        invoiceDate: invoices.invoiceDate,
        dueDate: invoices.dueDate,
        currency: invoices.currency,
        totalAmount: invoices.totalAmount,
        paidAmount: invoicePaidAmountSql(invoices),
        creditedAmount: invoiceCreditedAmountSql(invoices),
        createdAtCursor: invoicePageCursor.cursorValue.as("created_at_cursor"),
      })
      .from(invoices)
      .where(
        and(
          // A full read already resolved its invoice's matter, including an
          // empty client invoice or credit note reached through its client
          // or original, so only a listing is narrowed to the matter's rows.
          selection.full === undefined
            ? invoiceTouchesMatter(invoices, {
                organizationId: context.organizationId,
                workspaceId: listedWorkspaceId,
              })
            : undefined,
          invoiceWithinMatterAllowlist(
            invoices,
            context.accessibleWorkspaceIds,
          ),
          selection.ids === undefined
            ? undefined
            : inArray(
                invoices.id,
                selection.ids.map((id) => brandPersistedInvoiceId(id)),
              ),
          // A full read names its invoice, so what narrows a listing does
          // not apply to it.
          input.document_type === undefined || selection.full !== undefined
            ? undefined
            : eq(invoices.documentType, input.document_type),
          cursor === null
            ? undefined
            : invoicePageCursor.keysetAfter({
                cursor,
                idColumn: invoices.id,
                direction: "ascending",
              }),
        ),
      )
      .orderBy(asc(invoices.createdAt), asc(invoices.id))
      .limit(limit + 1),
  );

  const page = createCursorPage({
    rows,
    limit,
    cursorForItem: (item) =>
      invoicePageCursor.encode(item.createdAtCursor, item.id),
  });

  let invoiceList: ListedInvoice[] = page.items.map(
    ({
      createdAtCursor: _createdAtCursor,
      paidAmount,
      creditedAmount,
      ...invoice
    }) => ({
      ...invoice,
      ...invoicePaymentAmounts({
        totalAmount: invoice.totalAmount,
        paidAmount,
        creditedAmount,
        status: invoice.status,
      }),
    }),
  );
  if (selection.full !== undefined) {
    // A full read answers the one invoice it names, or says it is not there.
    const found = fullReadPage(invoiceList, selection.full);
    if (found === undefined || detail === undefined) {
      return notFoundResult("Invoice not found or not accessible");
    }
    found[0].detail = detail;
    invoiceList = found;
  }

  const payload = projectionPayload(LIST_INVOICES_PROJECTION, {
    invoices: invoiceList,
    nextCursor: page.nextCursor,
  });
  const textFields = [
    ...runTextFieldSpecs(invoiceListTextFieldSpecs(listedWorkspaceId), payload),
    ...runTextFieldSpecs(
      invoicePageDetailTextFieldSpecs(listedWorkspaceId),
      payload,
    ),
  ];

  return structuredEgressPlan({
    payload,
    textFields,
    redactInAnonymized: () => {
      for (const invoice of payload.invoices) {
        if (invoice.detail !== undefined) {
          invoice.detail = { ...invoice.detail, ...WITHHELD_INVOICE_BUYER };
        }
      }
    },
  });
};

type ListedInvoice = v.InferInput<
  typeof LIST_INVOICES_PROJECTION
>["invoices"][number];

// --- get_usage ----------------------------------------------------------

const getUsageArgsSchema = nullAsAbsent(v.strictObject({}));

const handleGetUsageTool: TypedMcpToolHandler<
  v.InferInput<typeof GET_USAGE_PROJECTION>
> = async ({ args, context }) => {
  if (!hasEffectiveAuthority(context, { organizationSettings: ["update"] })) {
    return errorResult("Forbidden");
  }

  const parsed = v.safeParse(getUsageArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }

  const entitlement = await Result.gen(() =>
    readOrgEntitlementHandler({
      safeDb: context.safeDb,
      organizationId: context.organizationId,
    }),
  );
  if (Result.isError(entitlement)) {
    return internalFailureResult(
      entitlement.error,
      "mcp.handleGetUsageTool.entitlement_error",
    );
  }

  // Passthrough: plan/seat/period/remaining-units are organization billing
  // data, not tenant-authored text.
  // The two payload branches are tied to GET_USAGE_NO_PLAN_PROJECTION /
  // GET_USAGE_ENTITLED_PROJECTION where they are built
  // (`readOrgEntitlementHandler`, handlers/usage/entitlement/get.ts).
  return toolDataResult(
    projectionPayload(GET_USAGE_PROJECTION, entitlement.value),
  );
};

const BILLING_TOOL_DEFINITIONS = [
  defineValibotMcpTool({
    consumesServices: false,
    annotations: {
      title: "List time entries",
      destructiveHint: false,
      readOnlyHint: true,
      openWorldHint: false,
    },
    description:
      "List time entries in a matter: pass matter_id, or one id in ids " +
      'with detail "full" to read that entry wherever it is; ' +
      "filter by document_id, user_id, date worked and status. " +
      "Rates are in minor currency " +
      "units. The response includes visibility: all_entries for billing " +
      "reviewers, or own_entries when the caller can see only their own time; " +
      "own_entries is not a matter total.",
    inputSchema: listTimeEntriesArgsSchema,
    inputAbsence: {
      document_id: AGENT_INPUT_ABSENCE.noFilter,
      status: AGENT_INPUT_ABSENCE.noFilter,
      user_id: AGENT_INPUT_ABSENCE.noFilter,
    },
    jsonSchemaProjectionWaiver: {
      ignoreActions: ["partial_check"],
      reason:
        "The matter_id/time_entry_id cross-field requirement stays authoritative in the runtime schema.",
    },
    access: "read",
    permissions: { type: "all", permissions: { timeEntry: ["read"] } },
    readClass: "tenant",
    anonymized: {
      exposure: "anonymize",
      textFields: [...TIME_ENTRY_LIST_TEXT_FIELD_PATHS],
    },
    feature: "FEATURE_TIME_BILLING",
    featureId: "time-billing",
    isVisibleToMemberRole: (memberRole) =>
      roles[memberRole].authorize({ timeEntry: ["read"] }).success,
    name: "list_time_entries",
    scope: "stella:read",
  }),
  defineValibotMcpTool({
    consumesServices: false,
    description:
      "Create or update a time entry. Omit time_entry_id to create (matter_id, " +
      "date_worked, timezone_id, duration_minutes, and narrative required; " +
      "document_id is optional context). Pass time_entry_id to update: " +
      "set date_worked (with timezone_id), duration_minutes, narrative, " +
      "invoice_narrative, " +
      "billable, no_charge, document_id (move the entry), task_code, " +
      "and/or activity_code. The timekeeper's effective rate is resolved " +
      "server-side. Durations are whole minutes. Returns the time entry ID.",
    inputSchema: saveTimeEntryArgsSchema,
    jsonSchemaProjectionWaiver: {
      ignoreActions: ["partial_check"],
      reason:
        "The create-vs-update field requirements stay authoritative in the runtime schema.",
    },
    annotations: {
      title: "Save time entry",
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
        property: "time_entry_id",
        present: {
          operation: "update",
          permissions: { timeEntry: ["update"] },
        },
        absent: { operation: "create", permissions: { timeEntry: ["create"] } },
      },
    },
    anonymized: { exposure: "excluded", reason: "write" },
    feature: "FEATURE_TIME_BILLING",
    featureId: "time-billing",
    name: "save_time_entry",
    scope: "stella:billing_write",
  }),
  defineValibotMcpTool({
    consumesServices: false,
    annotations: {
      title: "Delete time entry",
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
      readOnlyHint: false,
    },
    description:
      "Delete a time entry. A draft entry is permanently deleted; an approved " +
      "entry is written off instead (kept for the audit trail, excluded from " +
      "billing). A billed entry cannot be deleted until its invoice is " +
      "reverted. Returns whether the entry was hard-deleted.",
    inputSchema: deleteTimeEntryArgsSchema,
    access: "write",
    accountAccess: "sandbox",
    permissions: { type: "all", permissions: { timeEntry: ["delete"] } },
    anonymized: { exposure: "excluded", reason: "write" },
    destructiveBehavior: { type: "always" },
    feature: "FEATURE_TIME_BILLING",
    featureId: "time-billing",
    name: "delete_time_entry",
    scope: "stella:billing_write",
  }),
  defineValibotMcpTool({
    consumesServices: false,
    annotations: {
      title: "Resolve billing rate",
      destructiveHint: false,
      readOnlyHint: true,
      openWorldHint: false,
    },
    description:
      "Resolve a matter's hourly rate for a date from the matter's, else client's, else firm's default table: " +
      "user+activity > role+activity > activity > user > role > default. " +
      "Returns minor-unit rate, currency, source, or nulls.",
    inputSchema: resolveRateArgsSchema,
    access: "read",
    permissions: { type: "all", permissions: BILLING_MATTER_READ_PERMISSION },
    readClass: "tenant",
    anonymized: { exposure: "passthrough" },
    feature: "FEATURE_TIME_BILLING",
    featureId: "time-billing",
    name: "resolve_rate",
    scope: "stella:read",
  }),
  defineValibotMcpTool({
    consumesServices: false,
    annotations: {
      title: "List invoices",
      destructiveHint: false,
      readOnlyHint: true,
      openWorldHint: false,
    },
    description:
      "List invoices in a matter (pass matter_id). number is null before " +
      "numbering; totals are integer minor units. " +
      'detail "full" adds the invoice\'s lines with ' +
      "their recorded source values, totals with the VAT breakdown, taxable " +
      "supply date, seller profile id, buyer, and attached time entries and " +
      "expenses; a client invoice needs access to every matter it bills.",
    inputSchema: listInvoicesArgsSchema,
    inputAbsence: {
      document_type: AGENT_INPUT_ABSENCE.noFilter,
    },
    jsonSchemaProjectionWaiver: {
      ignoreActions: ["partial_check"],
      reason:
        "The matter_id/invoice_id cross-field requirement stays authoritative in the runtime schema.",
    },
    access: "read",
    permissions: { type: "all", permissions: BILLING_MATTER_READ_PERMISSION },
    readClass: "tenant",
    anonymized: {
      exposure: "anonymize",
      textFields: [
        INVOICE_LIST_TEXT_FIELD_PATH,
        ...INVOICE_DETAIL_TEXT_FIELD_PATHS,
      ],
    },
    feature: "FEATURE_TIME_BILLING",
    featureId: "time-billing",
    name: "list_invoices",
    scope: "stella:read",
  }),
  defineValibotMcpTool({
    consumesServices: false,
    annotations: {
      title: "Get usage",
      destructiveHint: false,
      readOnlyHint: true,
      openWorldHint: false,
    },
    description:
      "Read the organization's current usage entitlement: plan, seats, billing " +
      "period, and how many usage units (AI credits) remain this period. " +
      "Returns { entitlement: null } when the organization has no active plan. " +
      "Requires organization-settings management access.",
    inputSchema: getUsageArgsSchema,
    access: "read",
    permissions: {
      type: "all",
      permissions: { organizationSettings: ["update"] },
    },
    readClass: "tenant",
    anonymized: { exposure: "passthrough" },
    feature: "FEATURE_USAGE",
    isVisibleToMemberRole: (memberRole) =>
      roles[memberRole].authorize({ organizationSettings: ["update"] }).success,
    name: "get_usage",
    scope: "stella:read",
  }),
] as const satisfies readonly McpToolDefinition[];

export const BILLING_TOOL_HANDLERS = {
  list_time_entries: handleListTimeEntriesTool,
  save_time_entry: handleSaveTimeEntryTool,
  delete_time_entry: handleDeleteTimeEntryTool,
  resolve_rate: handleResolveRateTool,
  list_invoices: handleListInvoicesTool,
  get_usage: handleGetUsageTool,
} satisfies Record<
  (typeof BILLING_TOOL_DEFINITIONS)[number]["name"],
  McpToolHandler
>;

export const BILLING_TOOL_SET = defineMcpToolSet(
  BILLING_TOOL_DEFINITIONS,
  BILLING_TOOL_HANDLERS,
  {
    delete_time_entry: defineChatProjectionMcpToolOutput(
      DELETE_TIME_ENTRY_PROJECTION,
    ),
    get_usage: defineChatProjectionMcpToolOutput(GET_USAGE_PROJECTION),
    list_invoices: defineChatProjectionMcpToolOutput(LIST_INVOICES_PROJECTION),
    list_time_entries: defineChatProjectionMcpToolOutput(
      LIST_TIME_ENTRIES_PROJECTION,
    ),
    resolve_rate: defineChatProjectionMcpToolOutput(RESOLVE_RATE_PROJECTION),
    save_time_entry: defineChatProjectionMcpToolOutput(
      SAVE_TIME_ENTRY_PROJECTION,
    ),
  },
);
