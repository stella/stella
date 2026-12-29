import { Result } from "better-result";
import * as v from "valibot";

import {
  AGENT_INPUT_ABSENCE,
  AGENT_INPUT_NORMALIZATION_KIND,
  AGENT_INPUT_REFUSAL_REASON,
} from "@stll/agent-input";
import { apiDateSchema } from "@stll/api-contract/api-date";
import {
  AUDIT_CHANGES_STATUS,
  AUDIT_PERFORMER_FILTER,
  AUDIT_RESOURCE_TYPE,
} from "@stll/api-contract/audit-log";
import {
  ORGANIZATION_EVALUATION_LIMIT,
  ORGANIZATION_EVALUATION_LIMIT_REACHED_CODE,
  organizationCreateOutputSchema,
} from "@stll/api-contract/organization-create";
import { BOE_SEARCH_PAGE_LIMITS, RELATION_TYPES } from "@stll/boe";
import { parsePlainDate } from "@stll/time";

import { DOCUMENT_PROCESSING_MODES } from "@/api/db/schema";
import {
  type AuditLogFilterInput,
  queryAuditLogPage,
  readAuditLogFilter,
} from "@/api/handlers/audit-logs/query";
import { mapBoeError } from "@/api/handlers/legislation/boe-error";
import { updateOrganizationSettingsHandler } from "@/api/handlers/organization-settings/update";
import { organizationCreateBodySchema } from "@/api/handlers/organizations/schema";
import { addWorkspaceMemberHandler } from "@/api/handlers/workspaces/members/add";
import { removeWorkspaceMemberHandler } from "@/api/handlers/workspaces/members/remove";
import {
  ADD_MATTER_MEMBER_PROJECTION,
  REMOVE_MATTER_MEMBER_PROJECTION,
  SEARCH_BOE_LEGISLATION_PROJECTION,
  UPDATE_ORGANIZATION_SETTINGS_PROJECTION,
} from "@/api/lib/chat/projections";
import { boeClient } from "@/api/lib/legal-search/boe-client";
import { LIMITS } from "@/api/lib/limits";
import { TIME_ZONE_ID_MAX_LENGTH } from "@/api/lib/organization-time-zone";
import { projectionPayload } from "@/api/lib/projection-totality";
import { normalizeTenantPageLimit } from "@/api/lib/rate-limit/action-size-limits";
import {
  brandPersistedUserId,
  brandPersistedWorkspaceId,
} from "@/api/lib/safe-id-boundaries";
import { hasEffectiveAuthority } from "@/api/mcp/effective-authority";
import {
  cursorInput,
  nullAsAbsent,
  uuidInputSchema,
} from "@/api/mcp/input-schemas";
import { withThirdPartyOutbound } from "@/api/mcp/third-party-outbound";
import type {
  McpToolDefinition,
  McpToolHandler,
  TypedMcpToolHandler,
  TypedMcpToolResponse,
} from "@/api/mcp/tool-types";
import { defineMcpToolSet } from "@/api/mcp/tool-types";
import {
  bindWorkspaceRecorder,
  ensureActiveWorkspace,
  errorResult,
  internalFailureResult,
  legalCitationLinkFields,
  structuredErrorResult,
  toolDataResult,
  validationErrorResult,
} from "@/api/mcp/tool-utils";
import {
  defineChatProjectionMcpToolOutput,
  defineMcpToolOutput,
  defineProjectedMcpToolOutput,
  defineValibotMcpTool,
} from "@/api/mcp/valibot-tool-definition";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { openMcpRead } from "@/api/mcp/write-tool-authority";

/** Consolidated-law relation kinds accepted by search_boe_legislation `relation_type`. */
const RELATION_TYPE_VALUES = [
  RELATION_TYPES.modifies,
  RELATION_TYPES.modifiedBy,
  RELATION_TYPES.derogates,
  RELATION_TYPES.derogatedBy,
  RELATION_TYPES.all,
] as const;

/** BOE consolidated-law identifier, e.g. BOE-A-1889-4763. Mirrors the routes. */
const BOE_LAW_ID = /^BOE-[A-Z]-\d{4}-\d+$/u;
/** BOE search date filters are YYYYMMDD (mirrors legislation/boe/search.ts). */
const BOE_DATE = /^\d{8}$/u;
/** BOE search cursor is a numeric offset (mirrors legislation/boe/search.ts). */
const BOE_OFFSET_CURSOR = /^\d{1,5}$/u;

const isBoeOffsetCursor = (value: string): boolean =>
  BOE_OFFSET_CURSOR.test(value);

const DATE_ONLY_BOUND = /^\d{4}-\d{2}-\d{2}$/u;
const ISO_TIMESTAMP_BOUND =
  /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u;

const isRealCalendarDate = (value: string): boolean =>
  parsePlainDate(value.slice(0, 10)) !== null;

const isRangeBound = (value: string): boolean =>
  DATE_ONLY_BOUND.test(value)
    ? isRealCalendarDate(value)
    : ISO_TIMESTAMP_BOUND.test(value) && isRealCalendarDate(value);

/** A range bound: an ISO date-time, or a date whose whole UTC day the bound covers. */
const auditRangeBoundSchema = v.pipe(
  v.string(),
  v.maxLength(LIMITS.mcpAuditRangeBoundMaxChars),
  v.check(isRangeBound, "Expected an ISO date-time or a YYYY-MM-DD date"),
);

/** Widen a date-only bound to the edge of its UTC day so `date_to: 2026-09-05` includes that day. */
const widenDateOnlyBound = (bound: string, edge: "start" | "end"): string =>
  DATE_ONLY_BOUND.test(bound)
    ? `${bound}T${edge === "start" ? "00:00:00.000" : "23:59:59.999"}Z`
    : bound;

const listAuditLogArgsSchema = nullAsAbsent(
  v.pipe(
    v.strictObject({
      matter_id: v.optional(uuidInputSchema("Matter ID")),
      action: v.optional(
        v.pipe(
          v.string(),
          v.minLength(LIMITS.mcpNonEmptyMin),
          v.description("Audit action"),
        ),
      ),
      resource_type: v.optional(
        v.pipe(
          v.string(),
          v.minLength(LIMITS.mcpNonEmptyMin),
          v.description("Resource type"),
        ),
      ),
      resource_id: v.optional(
        v.pipe(
          v.string(),
          v.minLength(LIMITS.mcpNonEmptyMin),
          v.description("Resource id; requires resource_type"),
        ),
      ),
      user_id: v.optional(
        v.pipe(
          v.string(),
          v.minLength(LIMITS.mcpNonEmptyMin),
          v.description("Actor user id"),
        ),
      ),
      performer: v.optional(
        v.pipe(
          v.picklist(Object.values(AUDIT_PERFORMER_FILTER)),
          v.description("Members and their agents, or services"),
        ),
      ),
      date_from: v.optional(
        v.pipe(
          auditRangeBoundSchema,
          v.description(
            "Created at or after this ISO date-time or YYYY-MM-DD start (UTC)",
          ),
        ),
      ),
      date_to: v.optional(
        v.pipe(
          auditRangeBoundSchema,
          v.description(
            "Created at or before this ISO date-time or YYYY-MM-DD end (UTC)",
          ),
        ),
      ),
      limit: v.optional(
        v.pipe(
          v.number(),
          v.integer(),
          v.minValue(LIMITS.mcpListPageSizeMin),
          v.maxValue(LIMITS.mcpListPageSizeMax),
          v.description("Max entries to return"),
        ),
      ),
      cursor: cursorInput({
        description: "Next-page cursor",
      }),
    }),
    v.forward(
      v.partialCheck(
        [["resource_type"], ["resource_id"]],
        ({ resource_id, resource_type }) =>
          resource_id === undefined || resource_type !== undefined,
        "resource_type is required when resource_id is provided",
      ),
      ["resource_id"],
    ),
  ),
);

const LIST_AUDIT_LOG_TOOL_DEFINITION = defineValibotMcpTool({
  consumesServices: false,
  annotations: {
    title: "List audit log",
    destructiveHint: false,
    readOnlyHint: true,
    openWorldHint: false,
  },
  description:
    "Read organization audits newest first. Change detail is null unless " +
    'changesStatus is "visible". Requires audit-log access.',
  inputSchema: listAuditLogArgsSchema,
  inputAbsence: {
    matter_id: AGENT_INPUT_ABSENCE.noFilter,
    action: AGENT_INPUT_ABSENCE.noFilter,
    resource_type: AGENT_INPUT_ABSENCE.noFilter,
    resource_id: AGENT_INPUT_ABSENCE.noFilter,
    user_id: AGENT_INPUT_ABSENCE.noFilter,
    performer: AGENT_INPUT_ABSENCE.noFilter,
  },
  jsonSchemaProjectionWaiver: {
    ignoreActions: ["check", "partial_check"],
    reason:
      "The range-bound check (ISO date-time or date) and the resource_id dependency cannot be projected; both remain authoritative in the runtime schema.",
  },
  // Audit payloads carry free-form tenant-authored change diffs whose text
  // fields cannot be enumerated for redaction, so this read tool fails closed
  // and never appears on the anonymized surface.
  access: "read",
  readClass: "tenant",
  permissions: { type: "all", permissions: { auditLog: ["read"] } },
  anonymized: { exposure: "excluded", reason: "dynamic_tenant_payload" },
  name: "list_audit_log",
  scope: "stella:admin_read",
});

const LIST_AUDIT_LOG_OUTPUT_SCHEMA = v.strictObject({
  items: v.array(
    v.strictObject({
      id: v.string(),
      createdAt: v.string(),
      userId: v.string(),
      actor: v.string(),
      action: v.string(),
      resourceType: v.string(),
      resourceId: v.string(),
      resource: v.variant("kind", [
        v.strictObject({
          kind: v.picklist(Object.values(AUDIT_RESOURCE_TYPE)),
          id: v.string(),
          name: v.nullable(v.string()),
          available: v.boolean(),
        }),
        v.strictObject({
          kind: v.literal("unknown"),
          rawKind: v.string(),
          id: v.string(),
          name: v.null(),
          available: v.literal(false),
        }),
      ]),
      changes: v.unknown(),
      changesStatus: v.picklist(Object.values(AUDIT_CHANGES_STATUS)),
    }),
  ),
  limit: v.pipe(v.number(), v.integer()),
  nextCursor: v.nullable(v.string()),
});

// --- search_boe_legislation -------------------------------------------------

const searchBoeLegislationArgsSchema = nullAsAbsent(
  v.pipe(
    v.strictObject({
      query: v.optional(
        v.pipe(
          v.string(),
          v.minLength(LIMITS.mcpNonEmptyMin),
          v.maxLength(LIMITS.boeSearchTextMaxChars),
          v.description("Consolidated legislation full-text query"),
        ),
      ),
      title: v.optional(
        v.pipe(
          v.string(),
          v.minLength(LIMITS.mcpNonEmptyMin),
          v.maxLength(LIMITS.boeSearchTextMaxChars),
          v.description("Title text"),
        ),
      ),
      department_code: v.optional(
        v.pipe(
          v.string(),
          v.minLength(LIMITS.mcpNonEmptyMin),
          v.maxLength(LIMITS.boeSearchCodeMaxChars),
          v.description("Department code"),
        ),
      ),
      legal_range_code: v.optional(
        v.pipe(
          v.string(),
          v.minLength(LIMITS.mcpNonEmptyMin),
          v.maxLength(LIMITS.boeSearchCodeMaxChars),
          v.description("Legal-range code (law rank)"),
        ),
      ),
      matter_code: v.optional(
        v.pipe(
          v.string(),
          v.minLength(LIMITS.mcpNonEmptyMin),
          v.maxLength(LIMITS.boeSearchCodeMaxChars),
          v.description("Subject-matter code"),
        ),
      ),
      date_from: v.optional(
        v.pipe(
          v.string(),
          v.regex(BOE_DATE),
          v.maxLength(LIMITS.boeDateLength),
          v.description("Published on or after YYYYMMDD"),
        ),
      ),
      date_to: v.optional(
        v.pipe(
          v.string(),
          v.regex(BOE_DATE),
          v.maxLength(LIMITS.boeDateLength),
          v.description("Published on or before YYYYMMDD"),
        ),
      ),
      limit: v.optional(
        v.pipe(
          v.number(),
          v.integer(),
          v.minValue(LIMITS.mcpPageSizeMin),
          v.maxValue(BOE_SEARCH_PAGE_LIMITS.maximum),
          v.description("Result limit"),
        ),
      ),
      cursor: cursorInput({
        description: "nextCursor from the previous page",
        // The one surface not paginated by a base64 codec: the BOE numbers its
        // own pages, so the offset it issued is what a continuation echoes.
        issuedBy: isBoeOffsetCursor,
      }),
      law_id: v.optional(
        v.pipe(
          v.string(),
          v.regex(BOE_LAW_ID),
          v.description("BOE law id (e.g. BOE-A-1889-4763); omit to search"),
        ),
      ),
      block_id: v.optional(
        v.pipe(
          v.string(),
          v.minLength(LIMITS.mcpNonEmptyMin),
          v.maxLength(LIMITS.mcpBoeBlockIdMaxChars),
          v.description("With law_id: read this block instead of the law"),
        ),
      ),
      relation_type: v.optional(
        v.pipe(
          v.picklist(RELATION_TYPE_VALUES),
          v.description(
            "With law_id: list this relation kind instead of the law",
          ),
        ),
      ),
      full_text: v.optional(
        v.pipe(
          v.boolean(),
          v.description("With law_id only: include consolidated full text"),
        ),
      ),
    }),
    // block_id, relation_type, and full_text all read a specific law.
    v.forward(
      v.partialCheck(
        [["law_id"], ["block_id"]],
        ({ law_id, block_id }) =>
          block_id === undefined || law_id !== undefined,
        "block_id requires law_id",
      ),
      ["block_id"],
    ),
    v.forward(
      v.partialCheck(
        [["law_id"], ["relation_type"]],
        ({ law_id, relation_type }) =>
          relation_type === undefined || law_id !== undefined,
        "relation_type requires law_id",
      ),
      ["relation_type"],
    ),
    v.forward(
      v.partialCheck(
        [["law_id"], ["full_text"]],
        ({ law_id, full_text }) =>
          full_text === undefined || law_id !== undefined,
        "full_text requires law_id",
      ),
      ["full_text"],
    ),
    // block_id and relation_type each replace the law body; they cannot combine.
    v.partialCheck(
      [["block_id"], ["relation_type"]],
      ({ block_id, relation_type }) =>
        block_id === undefined || relation_type === undefined,
      "Provide at most one of block_id or relation_type",
    ),
    // full_text applies to the law body, not to a single block or the relations.
    v.partialCheck(
      [["full_text"], ["block_id"], ["relation_type"]],
      ({ full_text, block_id, relation_type }) =>
        full_text === undefined ||
        (block_id === undefined && relation_type === undefined),
      "full_text does not apply with block_id or relation_type",
    ),
    // Search filters belong to search mode; a law_id selects read mode.
    v.partialCheck(
      [
        ["law_id"],
        ["query"],
        ["title"],
        ["department_code"],
        ["legal_range_code"],
        ["matter_code"],
        ["date_from"],
        ["date_to"],
        ["limit"],
        ["cursor"],
      ],
      (i) =>
        i.law_id === undefined ||
        (i.query === undefined &&
          i.title === undefined &&
          i.department_code === undefined &&
          i.legal_range_code === undefined &&
          i.matter_code === undefined &&
          i.date_from === undefined &&
          i.date_to === undefined &&
          i.limit === undefined &&
          i.cursor === undefined),
      "Search filters apply to search mode; drop law_id to search",
    ),
    // Search mode needs at least one substantive filter (mirrors boe-search).
    v.partialCheck(
      [
        ["law_id"],
        ["query"],
        ["title"],
        ["department_code"],
        ["legal_range_code"],
        ["matter_code"],
        ["date_from"],
        ["date_to"],
      ],
      (i) =>
        i.law_id !== undefined ||
        i.query !== undefined ||
        i.title !== undefined ||
        i.department_code !== undefined ||
        i.legal_range_code !== undefined ||
        i.matter_code !== undefined ||
        i.date_from !== undefined ||
        i.date_to !== undefined,
      "Provide law_id to read a law, or at least one search filter",
    ),
  ),
);

const SEARCH_BOE_LEGISLATION_TOOL_DEFINITION = defineValibotMcpTool({
  consumesServices: false,
  annotations: {
    title: "Search BOE legislation",
    destructiveHint: false,
    readOnlyHint: true,
    openWorldHint: true,
  },
  description:
    "Search and read Spanish consolidated legislation from the BOE. Search hits return the publisher link as primary `url`. In " +
    "search mode, pass query (free text) and/or filters (title, " +
    "department_code, legal_range_code, matter_code, date_from/date_to as " +
    "YYYYMMDD); at least one filter is required. In read mode, pass law_id " +
    "(e.g. BOE-A-1889-4763) to return the law with its block structure; add " +
    "full_text to include the consolidated text, block_id to return one " +
    "text block, or relation_type to list related laws instead. Returns " +
    "public statutory data.",
  inputSchema: searchBoeLegislationArgsSchema,
  inputAbsence: {
    department_code: AGENT_INPUT_ABSENCE.noFilter,
    legal_range_code: AGENT_INPUT_ABSENCE.noFilter,
    matter_code: AGENT_INPUT_ABSENCE.noFilter,
  },
  jsonSchemaProjectionWaiver: {
    ignoreActions: ["regex", "partial_check"],
    reason:
      "BOE date/id/cursor patterns and the law_id read/search mode rules remain authoritative in the runtime schema; the wire schema only advertises type and length bounds.",
  },
  access: "read",
  permissions: openMcpRead("public legislation corpus"),
  readClass: "public",
  anonymized: { exposure: "passthrough" },
  feature: "FEATURE_PUBLIC_LAW",
  name: "search_boe_legislation",
  scope: "stella:read",
});

const handleSearchBoeLegislationTool = withThirdPartyOutbound<
  v.InferInput<typeof SEARCH_BOE_LEGISLATION_PROJECTION>
>(async ({ args, context, permit }) => {
  if (!hasEffectiveAuthority(context, { workspace: ["read"] })) {
    return errorResult("Forbidden");
  }
  const boe = boeClient(permit);

  const parsed = v.safeParse(searchBoeLegislationArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  const input = parsed.output;

  // Read mode: a single consolidated law.
  if (input.law_id !== undefined) {
    const lawId = input.law_id;

    if (input.block_id !== undefined) {
      const blockId = input.block_id;
      const block = await Result.tryPromise({
        try: async () =>
          await (
            context.testDependencies?.getLawTextBlock ?? boe.getLawTextBlock
          )(lawId, blockId),
        catch: mapBoeError,
      });
      if (Result.isError(block)) {
        return internalFailureResult(
          block.error,
          "mcp.handleSearchBoeLegislationTool.block_error",
        );
      }
      return toolDataResult({ lawId, blockId, block: block.value });
    }

    if (input.relation_type !== undefined) {
      const relationType = input.relation_type;
      const related = await Result.tryPromise({
        try: async () => await boe.findRelatedLaws(lawId, relationType),
        catch: mapBoeError,
      });
      if (Result.isError(related)) {
        return internalFailureResult(
          related.error,
          "mcp.handleSearchBoeLegislationTool.related_error",
        );
      }
      return toolDataResult(related.value);
    }

    // Default read: the law plus its block structure. Both are external BOE
    // fetches with no shared DB client, so they run concurrently.
    const includeFullText = input.full_text === true;
    const detail = await Result.tryPromise({
      try: async () => {
        const [law, structure] = await Promise.all([
          boe.getConsolidatedLaw(lawId, {
            metadata: true,
            ...(includeFullText ? { fullText: true } : {}),
          }),
          boe.getLawStructure(lawId),
        ]);
        return { law, structure };
      },
      catch: mapBoeError,
    });
    if (Result.isError(detail)) {
      return internalFailureResult(
        detail.error,
        "mcp.handleSearchBoeLegislationTool.detail_error",
      );
    }
    return toolDataResult(detail.value);
  }

  // Search mode.
  // agent-input-normalization-ignore: cursor is an opaque server token, not a
  // caller-authored numeric field; decoding it remains owned by this tool.
  const offset =
    input.cursor === undefined ? undefined : Number.parseInt(input.cursor, 10);
  const result = await Result.tryPromise({
    try: async () =>
      await (
        context.testDependencies?.searchConsolidatedLegislation ??
        boe.searchConsolidatedLegislation
      )({
        ...(input.query === undefined ? {} : { text: input.query }),
        ...(input.title === undefined ? {} : { title: input.title }),
        ...(input.department_code === undefined
          ? {}
          : { departmentCode: input.department_code }),
        ...(input.legal_range_code === undefined
          ? {}
          : { legalRangeCode: input.legal_range_code }),
        ...(input.matter_code === undefined
          ? {}
          : { matterCode: input.matter_code }),
        ...(input.date_from === undefined ? {} : { dateFrom: input.date_from }),
        ...(input.date_to === undefined ? {} : { dateTo: input.date_to }),
        limit: normalizeTenantPageLimit(
          input.limit ?? BOE_SEARCH_PAGE_LIMITS.default,
        ),
        ...(offset === undefined ? {} : { offset }),
      }),
    catch: mapBoeError,
  });
  if (Result.isError(result)) {
    return internalFailureResult(
      result.error,
      "mcp.handleSearchBoeLegislationTool.result_error",
    );
  }
  // Publisher search has no held corpus identity. Its existing source URL
  // remains primary through the same citation resolver as corpus reads.
  const { data, ...envelope } = result.value;
  const payload = {
    ...envelope,
    ...(data === undefined
      ? {}
      : {
          data: data.map((item) => {
            const { url } = legalCitationLinkFields({
              url: null,
              sourceUrl: item.url_html_consolidada ?? item.url_eli ?? null,
            });
            return { ...item, url };
          }),
        }),
  };
  return toolDataResult(
    projectionPayload(SEARCH_BOE_LEGISLATION_PROJECTION, payload),
  );
});

// --- list_audit_log -----------------------------------------------------

const handleListAuditLogTool: McpToolHandler<
  v.InferInput<typeof LIST_AUDIT_LOG_OUTPUT_SCHEMA>
> = async ({ args, context }) => {
  if (!hasEffectiveAuthority(context, { auditLog: ["read"] })) {
    return errorResult("Forbidden");
  }

  const parsed = v.safeParse(
    LIST_AUDIT_LOG_TOOL_DEFINITION.inputSchemaSource,
    args,
  );
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  const input = parsed.output;

  const filterInput: AuditLogFilterInput = {
    ...(input.matter_id === undefined
      ? {}
      : { workspaceId: brandPersistedWorkspaceId(input.matter_id) }),
    ...(input.action === undefined ? {} : { action: input.action }),
    ...(input.resource_type === undefined
      ? {}
      : { resourceType: input.resource_type }),
    ...(input.resource_id === undefined
      ? {}
      : { resourceId: input.resource_id }),
    ...(input.user_id === undefined
      ? {}
      : { userId: brandPersistedUserId(input.user_id) }),
    ...(input.performer === undefined ? {} : { performer: input.performer }),
    ...(input.date_from === undefined
      ? {}
      : { from: widenDateOnlyBound(input.date_from, "start") }),
    ...(input.date_to === undefined
      ? {}
      : { to: widenDateOnlyBound(input.date_to, "end") }),
    ...(input.limit === undefined ? {} : { limit: input.limit }),
    ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
  };

  // Replicate every rejection the backing read applies before querying.
  const read = readAuditLogFilter(filterInput);
  if (read.type === "invalid") {
    return structuredErrorResult({
      code: "validation_error",
      message: read.reason,
      issues: [
        {
          path: "",
          message: read.reason,
          reason: AGENT_INPUT_REFUSAL_REASON.unrecognized,
        },
      ],
    });
  }
  const filter = read.filter;

  const page = await Result.gen(() =>
    queryAuditLogPage({
      safeDb: context.safeDb,
      organizationId: context.organizationId,
      userId: context.userId,
      featureAccessSnapshot: context.featureAccessSnapshot,
      recordAuditEvent: context.recordAuditEvent,
      query: filter,
    }),
  );
  if (Result.isError(page)) {
    return internalFailureResult(
      page.error,
      "mcp.handleListAuditLogTool.page_error",
    );
  }
  return toolDataResult(
    projectionPayload(LIST_AUDIT_LOG_OUTPUT_SCHEMA, {
      ...page.value,
      items: page.value.items.map((item) => ({
        id: item.id,
        createdAt: item.createdAt.toISOString(),
        userId: item.userId,
        actor: item.actor,
        action: item.action,
        resourceType: item.resourceType,
        resourceId: item.resourceId,
        resource:
          item.resource.kind === AUDIT_RESOURCE_TYPE.WORKSPACE
            ? {
                kind: item.resource.kind,
                id: item.resource.id,
                name: item.resource.name,
                available: item.resource.available,
              }
            : item.resource,
        changes: item.changes,
        changesStatus: item.changesStatus,
      })),
    }),
  );
};

// --- Matter membership and organization settings -------------------------

const addMatterMemberArgsSchema = nullAsAbsent(
  v.strictObject({
    matter_id: uuidInputSchema("Matter ID"),
    user_id: v.pipe(
      v.string(),
      v.nonEmpty(),
      v.description("Existing organization member ID"),
    ),
  }),
);

const removeMatterMemberArgsSchema = nullAsAbsent(
  v.strictObject({
    matter_id: uuidInputSchema("Matter ID"),
    user_id: v.pipe(
      v.string(),
      v.nonEmpty(),
      v.description("Matter member ID"),
    ),
    reassign_to: v.optional(
      v.pipe(
        v.string(),
        v.nonEmpty(),
        v.description("Takes over work, needs access; omit to unassign"),
      ),
    ),
    confirm: v.optional(
      v.pipe(v.boolean(), v.description("True after human approval")),
    ),
  }),
);

const updateOrganizationSettingsArgsSchema = nullAsAbsent(
  v.pipe(
    v.strictObject({
      matter_number_pattern: v.optional(
        v.pipe(
          v.string(),
          v.minLength(LIMITS.matterNumberPatternMinLength),
          v.maxLength(LIMITS.matterNumberPatternMaxLength),
          v.description("Pattern; send with matter_number_padding"),
        ),
      ),
      matter_number_padding: v.optional(
        v.pipe(
          v.number(),
          v.integer(),
          v.minValue(LIMITS.matterNumberPaddingMin),
          v.maxValue(LIMITS.matterNumberPaddingMax),
          v.description("Zero-padding width"),
        ),
      ),
      matter_numbering_enabled: v.optional(
        v.pipe(v.boolean(), v.description("Show matter numbers in titles")),
      ),
      prompt_caching_enabled: v.optional(
        v.pipe(v.boolean(), v.description("Toggle AI prompt caching")),
      ),
      document_processing_mode: v.optional(
        v.pipe(
          v.picklist(DOCUMENT_PROCESSING_MODES),
          v.description("Automatic PDF text extraction"),
        ),
      ),
      time_minimum_unit_minutes: v.optional(
        v.pipe(
          v.number(),
          v.integer(),
          v.minValue(LIMITS.timeMinimumUnitMinutesMin),
          v.maxValue(LIMITS.timeMinimumUnitMinutesMax),
          v.description("Minutes per increment; must divide 60"),
        ),
      ),
      time_edit_window_days: v.optional(
        v.pipe(
          v.number(),
          v.integer(),
          v.minValue(LIMITS.timeEditWindowDaysMin),
          v.description("Entry edit window in days"),
        ),
      ),
      time_locked_through_month: v.optional(
        v.pipe(
          v.nullable(apiDateSchema),
          v.description("Locked month-end date; null unlocks"),
        ),
      ),
      time_narrative_required: v.optional(
        v.pipe(v.boolean(), v.description("Require time-entry narrative")),
      ),
      time_zone: v.optional(
        v.pipe(
          v.nullable(
            v.pipe(
              v.string(),
              v.nonEmpty(),
              v.maxLength(TIME_ZONE_ID_MAX_LENGTH),
            ),
          ),
          v.description(
            "IANA zone; null follows the primary practice jurisdiction",
          ),
        ),
      ),
    }),
    v.check(
      (input) => Object.values(input).some((value) => value !== undefined),
      "Provide at least one setting to change",
    ),
    v.partialCheck(
      [["matter_number_pattern"], ["matter_number_padding"]],
      ({ matter_number_pattern, matter_number_padding }) =>
        (matter_number_pattern === undefined) ===
        (matter_number_padding === undefined),
      "matter_number_pattern and matter_number_padding must be sent together",
    ),
  ),
);

const ADD_MATTER_MEMBER_TOOL_DEFINITION = defineValibotMcpTool({
  consumesServices: false,
  name: "add_matter_member",
  description: "Grant an organization member matter access.",
  inputSchema: addMatterMemberArgsSchema,
  nonDestructiveReason:
    "Only inserts a new matter membership and its audit event; existing membership returns a conflict without changing it.",
  annotations: {
    title: "Add matter member",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  access: "write",
  accountAccess: "standard",
  permissions: { type: "all", permissions: { workspace: ["update"] } },
  anonymized: { exposure: "excluded", reason: "write" },
  // Who can open a matter is a matter edit, gated by the matter update
  // permission like every other one; it needs no admin consent.
  scope: "stella:matters_write",
});

const REMOVE_MATTER_MEMBER_TOOL_DEFINITION = defineValibotMcpTool({
  consumesServices: false,
  name: "remove_matter_member",
  description:
    "Revoke matter access and cancel desktop edits; reassign or unassign work. Requires approval (confirm:true).",
  inputSchema: removeMatterMemberArgsSchema,
  annotations: {
    title: "Remove matter member",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  access: "write",
  accountAccess: "standard",
  permissions: { type: "all", permissions: { workspace: ["update"] } },
  anonymized: { exposure: "excluded", reason: "write" },
  destructiveBehavior: { type: "always" },
  scope: "stella:matters_write",
});

const CREATE_ORGANIZATION_TOOL_DEFINITION = defineValibotMcpTool({
  consumesServices: false,
  name: "create_organization",
  description: `Create an owned organization after human approval (confirm:true). Lifetime cap: ${ORGANIZATION_EVALUATION_LIMIT} evaluations; deletion never resets it. ${ORGANIZATION_EVALUATION_LIMIT_REACHED_CODE}: no evaluations left. Existing paid organizations keep access. Next: stella auth login; select the new organization.`,
  inputNormalization: {
    slug: { kind: AGENT_INPUT_NORMALIZATION_KIND.slug },
  },
  inputSchema: nullAsAbsent(
    v.strictObject({
      ...organizationCreateBodySchema.entries,
      confirm: v.optional(
        v.pipe(v.boolean(), v.description("True after human approval")),
      ),
    }),
  ),
  jsonSchemaProjectionWaiver: {
    ignoreActions: ["trim"],
    reason:
      "The runtime schema trims organization names and slugs before validation.",
  },
  nonDestructiveReason:
    "Creates a new organization without modifying existing organizations or their memberships.",
  annotations: {
    title: "Create organization",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  access: "write",
  accountAccess: "account-control",
  permissions: {
    type: "delegated",
    reason:
      "The organizations.create session capability checks the account-level organization creation scope before dispatch.",
  },
  anonymized: { exposure: "excluded", reason: "write" },
  scope: "stella:organization_create",
});

const handleCreateOrganizationTool: McpToolHandler = async ({
  args,
  context,
}) => {
  const { CAPABILITY_TOOL_HANDLERS } =
    await import("@/api/mcp/capability-tools");
  const { confirm, ...body } = args;
  return await CAPABILITY_TOOL_HANDLERS.write_capability({
    args: { capability: "organizations.create", input: { body }, confirm },
    context,
  });
};

const UPDATE_ORGANIZATION_SETTINGS_TOOL_DEFINITION = defineValibotMcpTool({
  consumesServices: false,
  name: "update_organization_settings",
  description:
    "Update supplied non-secret settings. Pair matter_number_pattern with matter_number_padding. Provider secrets: dashboard; jurisdictions: set_practice_jurisdictions.",
  inputSchema: updateOrganizationSettingsArgsSchema,
  nonDestructiveReason:
    "Updates reversible non-secret settings without deleting resources or revoking access.",
  jsonSchemaProjectionWaiver: {
    ignoreActions: ["check", "partial_check"],
    reason:
      "The runtime schema enforces a non-empty update and paired matter-number pattern and padding.",
  },
  annotations: {
    title: "Update organization settings",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  access: "write",
  accountAccess: "account-control",
  permissions: {
    type: "all",
    permissions: { organizationSettings: ["update"] },
  },
  anonymized: { exposure: "excluded", reason: "write" },
  scope: "stella:admin_write",
});

const handleAddMember = async ({
  context,
  requestedWorkspaceId,
  userId,
}: {
  context: AuthorizedMcpRequestContext;
  requestedWorkspaceId: string;
  userId: string;
}): Promise<
  TypedMcpToolResponse<v.InferInput<typeof ADD_MATTER_MEMBER_PROJECTION>>
> => {
  if (!hasEffectiveAuthority(context, { workspace: ["update"] })) {
    return errorResult("Forbidden");
  }
  const workspaceId = ensureActiveWorkspace({
    context,
    workspaceId: requestedWorkspaceId,
  });
  if (typeof workspaceId !== "string") {
    return workspaceId;
  }
  const added = await Result.gen(() =>
    addWorkspaceMemberHandler({
      safeDb: context.safeDb,
      organizationId: context.organizationId,
      workspaceId,
      recordAuditEvent: bindWorkspaceRecorder(context, workspaceId),
      body: { userId: brandPersistedUserId(userId) },
    }),
  );
  if (Result.isError(added)) {
    return internalFailureResult(
      added.error,
      "mcp.handleAddMember.added_error",
    );
  }
  return toolDataResult(
    projectionPayload(ADD_MATTER_MEMBER_PROJECTION, {
      memberId: added.value.id,
    }),
  );
};

const handleRemoveMember = async ({
  context,
  requestedWorkspaceId,
  userId,
  reassignTo,
}: {
  context: AuthorizedMcpRequestContext;
  requestedWorkspaceId: string;
  userId: string;
  reassignTo?: string | undefined;
}): Promise<
  TypedMcpToolResponse<v.InferInput<typeof REMOVE_MATTER_MEMBER_PROJECTION>>
> => {
  if (!hasEffectiveAuthority(context, { workspace: ["update"] })) {
    return errorResult("Forbidden");
  }
  const workspaceId = ensureActiveWorkspace({
    context,
    workspaceId: requestedWorkspaceId,
  });
  if (typeof workspaceId !== "string") {
    return workspaceId;
  }
  const removed = await Result.gen(() =>
    removeWorkspaceMemberHandler({
      safeDb: context.safeDb,
      workspaceId,
      userId: brandPersistedUserId(userId),
      actorUserId: context.userId,
      reassignTo:
        reassignTo === undefined ? undefined : brandPersistedUserId(reassignTo),
      recordAuditEvent: bindWorkspaceRecorder(context, workspaceId),
    }),
  );
  if (Result.isError(removed)) {
    return internalFailureResult(
      removed.error,
      "mcp.handleRemoveMember.removed_error",
    );
  }
  return toolDataResult(
    projectionPayload(REMOVE_MATTER_MEMBER_PROJECTION, {
      removed: true,
      id: removed.value.id,
    }),
  );
};

const handleAddMatterMemberTool: TypedMcpToolHandler<
  v.InferInput<typeof ADD_MATTER_MEMBER_PROJECTION>
> = async ({ args, context }) => {
  const parsed = v.safeParse(addMatterMemberArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  return await handleAddMember({
    context,
    requestedWorkspaceId: parsed.output.matter_id,
    userId: parsed.output.user_id,
  });
};

const handleRemoveMatterMemberTool: TypedMcpToolHandler<
  v.InferInput<typeof REMOVE_MATTER_MEMBER_PROJECTION>
> = async ({ args, context }) => {
  const parsed = v.safeParse(removeMatterMemberArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  return await handleRemoveMember({
    context,
    requestedWorkspaceId: parsed.output.matter_id,
    userId: parsed.output.user_id,
    reassignTo: parsed.output.reassign_to,
  });
};

const handleUpdateOrganizationSettingsTool: TypedMcpToolHandler<
  v.InferInput<typeof UPDATE_ORGANIZATION_SETTINGS_PROJECTION>
> = async ({ args, context }) => {
  const parsed = v.safeParse(updateOrganizationSettingsArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  const input = parsed.output;
  if (!hasEffectiveAuthority(context, { organizationSettings: ["update"] })) {
    return errorResult("Forbidden");
  }
  const updated = await Result.gen(() =>
    updateOrganizationSettingsHandler({
      safeDb: context.safeDb,
      organizationId: context.organizationId,
      recordAuditEvent: context.recordAuditEvent,
      body: {
        ...(input.matter_number_pattern === undefined
          ? {}
          : { matterNumberPattern: input.matter_number_pattern }),
        ...(input.matter_number_padding === undefined
          ? {}
          : { matterNumberPadding: input.matter_number_padding }),
        ...(input.matter_numbering_enabled === undefined
          ? {}
          : { matterNumberingEnabled: input.matter_numbering_enabled }),
        ...(input.prompt_caching_enabled === undefined
          ? {}
          : { promptCachingEnabled: input.prompt_caching_enabled }),
        ...(input.document_processing_mode === undefined
          ? {}
          : { documentProcessingMode: input.document_processing_mode }),
        ...(input.time_minimum_unit_minutes === undefined
          ? {}
          : { timeMinimumUnitMinutes: input.time_minimum_unit_minutes }),
        ...(input.time_edit_window_days === undefined
          ? {}
          : { timeEditWindowDays: input.time_edit_window_days }),
        ...(input.time_locked_through_month === undefined
          ? {}
          : { timeLockedThroughMonth: input.time_locked_through_month }),
        ...(input.time_narrative_required === undefined
          ? {}
          : { timeNarrativeRequired: input.time_narrative_required }),
        ...(input.time_zone === undefined ? {} : { timeZone: input.time_zone }),
      },
    }),
  );
  if (Result.isError(updated)) {
    return internalFailureResult(
      updated.error,
      "mcp.handleUpdateOrganizationSettingsTool.updated_error",
    );
  }
  // Activity protection can only be changed in Settings.
  const { protectAiActivity: _activity, ...settings } = updated.value;
  return toolDataResult(
    projectionPayload(UPDATE_ORGANIZATION_SETTINGS_PROJECTION, settings),
  );
};

const RESEARCH_ADMIN_TOOL_DEFINITIONS = [
  SEARCH_BOE_LEGISLATION_TOOL_DEFINITION,
  LIST_AUDIT_LOG_TOOL_DEFINITION,
  ADD_MATTER_MEMBER_TOOL_DEFINITION,
  REMOVE_MATTER_MEMBER_TOOL_DEFINITION,
  UPDATE_ORGANIZATION_SETTINGS_TOOL_DEFINITION,
  CREATE_ORGANIZATION_TOOL_DEFINITION,
] as const satisfies readonly McpToolDefinition[];

export const RESEARCH_ADMIN_TOOL_HANDLERS = {
  search_boe_legislation: handleSearchBoeLegislationTool,
  list_audit_log: handleListAuditLogTool,
  add_matter_member: handleAddMatterMemberTool,
  remove_matter_member: handleRemoveMatterMemberTool,
  update_organization_settings: handleUpdateOrganizationSettingsTool,
  create_organization: handleCreateOrganizationTool,
} satisfies Record<
  (typeof RESEARCH_ADMIN_TOOL_DEFINITIONS)[number]["name"],
  McpToolHandler
>;

export const RESEARCH_ADMIN_TOOL_SET = defineMcpToolSet(
  RESEARCH_ADMIN_TOOL_DEFINITIONS,
  RESEARCH_ADMIN_TOOL_HANDLERS,
  {
    list_audit_log: defineMcpToolOutput(LIST_AUDIT_LOG_OUTPUT_SCHEMA),
    create_organization: defineProjectedMcpToolOutput(
      organizationCreateOutputSchema,
      (result) => v.parse(organizationCreateOutputSchema, result),
    ),
    add_matter_member: defineChatProjectionMcpToolOutput(
      ADD_MATTER_MEMBER_PROJECTION,
    ),
    remove_matter_member: defineChatProjectionMcpToolOutput(
      REMOVE_MATTER_MEMBER_PROJECTION,
    ),
    update_organization_settings: defineChatProjectionMcpToolOutput(
      UPDATE_ORGANIZATION_SETTINGS_PROJECTION,
    ),
    search_boe_legislation: defineChatProjectionMcpToolOutput(
      SEARCH_BOE_LEGISLATION_PROJECTION,
    ),
  },
);
