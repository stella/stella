import { panic, Result } from "better-result";
import { deepEquals } from "bun";
import * as v from "valibot";

import {
  AGENT_INPUT_ABSENCE,
  AGENT_INPUT_NORMALIZATION_KIND,
  AGENT_INPUT_REFUSAL_REASON,
} from "@stll/agent-input";
import { displayNameSchema } from "@stll/api-contract/display-name";
import {
  clauseLanguageTagSchema,
  clauseTitleSchema,
  documentTypeKeySchema,
  knowledgeLongTextSchema,
  nonEmptyArraySchema,
  nonEmptyStringSchema,
  positiveIntegerSchema,
} from "@stll/api-contract/domain-schemas";
import { pushEach } from "@stll/collections";
import { BLOCK_DIRECTIVE_KINDS } from "@stll/template-conditions";

import { listCategoriesHandler } from "@/api/handlers/clauses/categories";
import { createClauseHandler } from "@/api/handlers/clauses/create";
import { deleteClauseHandler } from "@/api/handlers/clauses/delete";
import {
  getClauseHandler,
  getClauseVersionHandler,
  listClausesHandler,
} from "@/api/handlers/clauses/read";
import { updateClauseHandler } from "@/api/handlers/clauses/update";
import { DOCUMENT_TYPE_NOT_FOUND_MESSAGE } from "@/api/handlers/playbooks/assert-document-type";
import { createPlaybookDefinitionHandler } from "@/api/handlers/playbooks/create-shared";
import {
  getPlaybookDefinitionHandler,
  listPlaybookDefinitionsPage,
} from "@/api/handlers/playbooks/read";
import { updatePlaybookDefinitionHandler } from "@/api/handlers/playbooks/update-shared";
import { loadOrgSettingsForAuth } from "@/api/lib/ai-config-loader";
import { captureError } from "@/api/lib/analytics/capture";
import { arrayOrEmpty } from "@/api/lib/array";
import type { SafeId } from "@/api/lib/branded-types";
import {
  READ_DOCUMENT_REVIEW_PROJECTION,
  START_DOCUMENT_REVIEW_PROJECTION,
} from "@/api/lib/chat/document-review-projections";
import {
  DELETED_TRUE_PROJECTION,
  LIST_CLAUSES_PROJECTION,
  LIST_PLAYBOOKS_PROJECTION,
  RUN_PLAYBOOK_PROJECTION,
  SAVE_CLAUSE_PROJECTION,
  SAVE_PLAYBOOK_PROJECTION,
} from "@/api/lib/chat/projections";
import {
  CLAUSE_LIST_KINDS,
  type ClauseBody,
  type ClauseParagraph,
  type ClauseRun,
  isClauseBody,
  normalizeClauseBody,
} from "@/api/lib/clauses/types";
import { loadLatestApprovedVersion } from "@/api/lib/document-review/approved-playbook-versions";
import {
  openPlaybookRun,
  playbookRunUse,
} from "@/api/lib/document-review/open-playbook-run";
import { playbookRunFailureDetails } from "@/api/lib/document-review/playbook-run-refusal";
import { playbookRunStartError } from "@/api/lib/document-review/playbook-run-start";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { requestExtractionRunStore } from "@/api/lib/extraction-runs/request-run-store";
import { withoutLibraryEditor } from "@/api/lib/library/last-editor";
import { LIMITS } from "@/api/lib/limits";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { projectionPayload } from "@/api/lib/projection-totality";
import { createModelActionAdmitter } from "@/api/lib/rate-limit/model-action-admission";
import {
  brandPersistedClauseCategoryId,
  brandPersistedClauseId,
  brandPersistedClauseVersionId,
  brandPersistedEntityId,
  brandPersistedPlaybookDefinitionId,
} from "@/api/lib/safe-id-boundaries";
import { recordLibraryUsesAfterCommit } from "@/api/lib/templates/library-usage/record";
import { startWorkflow } from "@/api/lib/workflow-queue";
import { authorizeExtractionStart } from "@/api/lib/workflow/extraction-start-authority";
import {
  positionSourceEntityIds,
  positionSources,
  readablePositionSources,
  withReadableSources,
} from "@/api/lib/workflow/playbook-position-sources";
import { POSITION_LIMITS } from "@/api/lib/workflow/playbook-positions";
import type {
  PlaybookScope,
  Position,
  PositionSource,
} from "@/api/lib/workflow/playbook-positions";
import {
  REFERENCED_CLAUSE_NOT_FOUND,
  REFERENCED_CLAUSE_VERSION_NOT_FOUND,
} from "@/api/lib/workflow/playbook-positions-validation";
import { PLAYBOOK_RUN_PROJECTION } from "@/api/lib/workflow/playbook-run-projection";
import {
  handleReadDocumentReviewTool,
  handleStartDocumentReviewTool,
  readDocumentReviewDefinition,
  startDocumentReviewDefinition,
} from "@/api/mcp/document-review-tools";
import { hasEffectiveAuthority } from "@/api/mcp/effective-authority";
import { refusalIssues } from "@/api/mcp/error-codes";
import {
  cursorInput,
  nullAsAbsent,
  plainRecord,
  uuidInputSchema,
} from "@/api/mcp/input-schemas";
import {
  fullReadPage,
  listDetailInput,
  listIdsInput,
  resolveListSelection,
} from "@/api/mcp/list-selection";
import {
  mergePlaybookPositions,
  PLAYBOOK_EDITOR_FIELDS,
  playbookPositionInputSchema,
} from "@/api/mcp/playbook-position-input";
import type {
  PlaybookMergeIssue,
  PlaybookMergeIssueCode,
  PlaybookPositionInput,
} from "@/api/mcp/playbook-position-input";
import {
  deriveTextFieldPaths,
  runTextFieldSpecs,
} from "@/api/mcp/text-field-spec";
import type {
  McpStructuredTextField,
  McpToolDefinition,
  McpToolHandler,
  TypedMcpToolHandler,
} from "@/api/mcp/tool-types";
import { defineMcpToolSet } from "@/api/mcp/tool-types";
import {
  bindWorkspaceRecorder,
  ensureActiveWorkspace,
  errorResult,
  internalFailureResult,
  MCP_INTERNAL_ERROR_HINT,
  notFoundResult,
  structuredEgressPlan,
  structuredErrorResult,
  toolDataResult,
  validationErrorResult,
} from "@/api/mcp/tool-utils";
import {
  defineChatProjectionMcpToolOutput,
  defineValibotMcpTool,
} from "@/api/mcp/valibot-tool-definition";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";

import {
  categoryListTextFieldSpecs,
  CLAUSE_BODY_TEXT_FIELD_PATH,
  CLAUSE_VARIANT_BODY_TEXT_FIELD_PATH,
  CLAUSE_VERSION_BODY_TEXT_FIELD_PATH,
  clauseBodyTextFieldSpec,
  clauseCoreTextFieldSpecs,
  clauseListTextFieldSpecs,
  LIST_CLAUSES_TEXT_FIELD_PATHS,
  playbookListTextFieldSpecs,
  playbookPageDetailTextFieldSpecs,
  variantLabelTextFieldSpecs,
} from "./knowledge-tools-text-fields";

// --- list_clauses -------------------------------------------------------

const listClausesArgsSchema = nullAsAbsent(
  v.strictObject({
    ids: listIdsInput(),
    detail: listDetailInput(),
    version_id: v.optional(
      uuidInputSchema("With detail full: this version's body, as `version`"),
    ),
    category_id: v.optional(
      uuidInputSchema("List only clauses filed under this category"),
    ),
    query: v.optional(
      v.pipe(
        nonEmptyStringSchema,
        v.description("Filter clauses by a text query over title and body"),
      ),
    ),
    include_categories: v.optional(
      v.pipe(
        v.boolean(),
        v.description("Also return the organization's clause categories"),
      ),
    ),
    limit: v.optional(
      v.pipe(
        positiveIntegerSchema(LIMITS.mcpListPageSizeMax),
        v.description("Max clauses to return"),
      ),
    ),
    cursor: cursorInput({
      description: "nextCursor from the previous page",
    }),
  }),
);

type ListedClause = v.InferInput<
  typeof LIST_CLAUSES_PROJECTION
>["clauses"][number];

/** What a full read adds to its one clause, and the fields to redact in it. */
type ClauseFullRead =
  | {
      ok: true;
      value: Pick<ListedClause, "detail" | "version">;
      textFields: McpStructuredTextField[];
    }
  | {
      ok: false;
      refusal: ReturnType<
        typeof internalFailureResult | typeof structuredErrorResult
      >;
    };

const readClauseDetail = async ({
  clauseId,
  context,
  versionId,
}: {
  clauseId: SafeId<"clause">;
  context: AuthorizedMcpRequestContext;
  versionId: string | undefined;
}): Promise<ClauseFullRead> => {
  const organizationId = context.organizationId;

  if (versionId !== undefined) {
    const result = await Result.gen(() =>
      getClauseVersionHandler({
        safeDb: context.safeDb,
        organizationId,
        clauseId,
        versionId: brandPersistedClauseVersionId(versionId),
      }),
    );
    if (Result.isError(result)) {
      return {
        ok: false,
        refusal: internalFailureResult(result.error, "mcp.readClauseVersion"),
      };
    }
    const rawVersion = result.value;
    // Fail-closed (P7): a malformed version body aborts before any push runs,
    // exactly the Wave 4 fix — kept as inline control flow, unchanged.
    if (!isClauseBody(rawVersion.body)) {
      return { ok: false, refusal: unrecognizedClauseBody() };
    }
    const version = {
      ...rawVersion,
      body: rawVersion.body,
      createdAt: rawVersion.createdAt.toISOString(),
    } satisfies ListedClause["version"];
    const textFields = runTextFieldSpecs(
      [
        clauseBodyTextFieldSpec({
          path: CLAUSE_VERSION_BODY_TEXT_FIELD_PATH,
          body: (payload: { version: { body: ClauseBody } }) =>
            payload.version.body,
          organizationId,
        }),
      ],
      { version },
    );
    return { ok: true, value: { version }, textFields };
  }

  const result = await Result.gen(() =>
    getClauseHandler({ safeDb: context.safeDb, organizationId, clauseId }),
  );
  if (Result.isError(result)) {
    return {
      ok: false,
      refusal: internalFailureResult(result.error, "mcp.readClause"),
    };
  }
  const { metadata: _metadata, ...rawClause } = result.value;
  if (!isClauseBody(rawClause.body)) {
    return { ok: false, refusal: unrecognizedClauseBody() };
  }
  const variants = [];
  for (const rawVariant of rawClause.variants) {
    if (!isClauseBody(rawVariant.body)) {
      return { ok: false, refusal: unrecognizedClauseBody() };
    }
    variants.push({
      id: rawVariant.id,
      label: rawVariant.label,
      sortOrder: rawVariant.sortOrder,
      body: rawVariant.body,
      createdAt: rawVariant.createdAt.toISOString(),
    });
  }
  const clause = {
    ...rawClause,
    body: rawClause.body,
    createdAt: rawClause.createdAt.toISOString(),
    updatedAt: rawClause.updatedAt.toISOString(),
    variants,
    versions: rawClause.versions.map(({ createdAt, ...version }) => ({
      ...version,
      createdAt: createdAt.toISOString(),
    })),
  } satisfies ListedClause["detail"];
  const textFields = runTextFieldSpecs(
    clauseCoreTextFieldSpecs(organizationId),
    { clause },
  );
  pushEach(
    textFields,
    runTextFieldSpecs(
      [
        clauseBodyTextFieldSpec({
          path: CLAUSE_BODY_TEXT_FIELD_PATH,
          body: (payload: { body: ClauseBody }) => payload.body,
          organizationId,
        }),
      ],
      { body: clause.body },
    ),
  );
  for (const variant of clause.variants) {
    pushEach(
      textFields,
      runTextFieldSpecs(variantLabelTextFieldSpecs(organizationId), {
        variant,
      }),
    );
    pushEach(
      textFields,
      runTextFieldSpecs(
        [
          clauseBodyTextFieldSpec({
            path: CLAUSE_VARIANT_BODY_TEXT_FIELD_PATH,
            body: (payload: { body: ClauseBody }) => payload.body,
            organizationId,
          }),
        ],
        { body: variant.body },
      ),
    );
  }
  return { ok: true, value: { detail: clause }, textFields };
};

const unrecognizedClauseBody = () =>
  structuredErrorResult({
    code: "validation_error",
    message: "Clause body has an unrecognized format",
    issues: [
      {
        path: "body",
        message: "Clause body has an unrecognized format",
        reason: AGENT_INPUT_REFUSAL_REASON.unrecognized,
      },
    ],
  });

const handleListClausesTool: TypedMcpToolHandler<
  v.InferInput<typeof LIST_CLAUSES_PROJECTION>
> = async ({ args, context }) => {
  if (!hasEffectiveAuthority(context, { workspace: ["read"] })) {
    return errorResult("Forbidden");
  }

  const parsed = v.safeParse(listClausesArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  const input = parsed.output;
  const selection = resolveListSelection(input);
  if (!selection.ok) {
    return selection.refusal;
  }
  if (input.version_id !== undefined && selection.full === undefined) {
    // version_id names one version of one clause, so it needs that clause.
    const message =
      'version_id reads one version of one clause: pass that clause in ids with detail "full"';
    return structuredErrorResult({
      code: "validation_error",
      message,
      issues: [
        {
          path: "version_id",
          message,
          reason: AGENT_INPUT_REFUSAL_REASON.conflict,
        },
      ],
      hint: 'Pass ids with the one clause id and detail "full", or drop version_id to list.',
    });
  }

  let full: Extract<ClauseFullRead, { ok: true }> | undefined;
  // What a full read collects for redaction; a listing adds no detail.
  let detailTextFields: readonly McpStructuredTextField[] = [];
  if (selection.full !== undefined) {
    const read = await readClauseDetail({
      clauseId: brandPersistedClauseId(selection.full),
      context,
      versionId: input.version_id,
    });
    if (!read.ok) {
      return read.refusal;
    }
    full = read;
    detailTextFields = read.textFields;
  }

  const organizationId = context.organizationId;
  const listed = await Result.gen(() =>
    listClausesHandler({
      safeDb: context.safeDb,
      organizationId,
      ids: selection.ids?.map((id) => brandPersistedClauseId(id)),
      query: {
        // A full read names its clause, so what narrows a listing does not
        // apply to it.
        ...(input.category_id === undefined || full !== undefined
          ? {}
          : { categoryId: brandPersistedClauseCategoryId(input.category_id) }),
        ...(input.query === undefined || full !== undefined
          ? {}
          : { q: input.query }),
        ...(input.limit === undefined ? {} : { limit: input.limit }),
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
      },
    }),
  );
  if (Result.isError(listed)) {
    return internalFailureResult(
      listed.error,
      "mcp.handleListClausesTool.listed_error",
    );
  }
  let clauses: ListedClause[] = listed.value.items.map((item) => {
    const { createdAt, updatedAt, ...clause } = withoutLibraryEditor(item);
    return {
      ...clause,
      createdAt: createdAt.toISOString(),
      updatedAt: updatedAt.toISOString(),
    };
  });
  if (full !== undefined && selection.full !== undefined) {
    // A full read answers the one clause it names, or says it is not there.
    const found = fullReadPage(clauses, selection.full);
    if (found === undefined) {
      return notFoundResult("Clause not found");
    }
    // The full body and its token must come from the same read. A listing
    // requested afterwards can already describe a more recent edit.
    clauses = [
      {
        ...found[0],
        ...full.value,
        updatedAt: full.value.detail?.updatedAt ?? found[0].updatedAt,
      },
    ];
  }

  // Sequential await, not Promise.all: a single safeDb client cannot multiplex
  // the clause and category queries concurrently.
  const categoriesResult =
    input.include_categories === true
      ? await Result.gen(() =>
          listCategoriesHandler({
            safeDb: context.safeDb,
            organizationId,
          }),
        )
      : undefined;
  if (categoriesResult !== undefined && Result.isError(categoriesResult)) {
    return internalFailureResult(
      categoriesResult.error,
      "mcp.handleListClausesTool.categoriesResult_error",
    );
  }
  const categories =
    categoriesResult !== undefined && !Result.isError(categoriesResult)
      ? categoriesResult.value.categories.map(
          ({ createdAt, updatedAt, ...category }) => ({
            ...category,
            createdAt: createdAt.toISOString(),
            updatedAt: updatedAt.toISOString(),
          }),
        )
      : undefined;

  const payload = projectionPayload(LIST_CLAUSES_PROJECTION, {
    clauses,
    ...(categories ? { categories } : {}),
    nextCursor: listed.value.nextCursor,
  });
  const textFields = [
    ...runTextFieldSpecs(clauseListTextFieldSpecs(organizationId), payload),
    // Collected from the very objects now placed on the page's one record.
    ...detailTextFields,
    ...(categories
      ? runTextFieldSpecs(categoryListTextFieldSpecs(organizationId), {
          categories,
        })
      : []),
  ];

  return structuredEgressPlan({ payload, textFields });
};

// --- save_clause --------------------------------------------------------

const clauseRunArgSchema = v.strictObject({
  text: v.pipe(v.string(), v.description("Run text")),
  bold: v.optional(v.pipe(v.boolean(), v.description("Render the run bold"))),
  italic: v.optional(
    v.pipe(v.boolean(), v.description("Render the run italic")),
  ),
});

const clauseParagraphArgSchema = v.strictObject({
  text: v.pipe(
    v.string(),
    v.description(
      "Paragraph text; directive paragraphs use balanced literal tags, e.g. {% if enabled %} ... {% endif %}.",
    ),
  ),
  style: v.optional(
    v.pipe(v.string(), v.description("Optional paragraph style name")),
  ),
  level: v.optional(
    v.pipe(
      v.number(),
      v.integer(),
      v.description("Optional heading/outline level"),
    ),
  ),
  runs: v.optional(
    v.pipe(
      v.array(clauseRunArgSchema),
      v.description(
        "Optional inline formatting runs whose text concatenates to the paragraph",
      ),
    ),
  ),
  list_kind: v.optional(
    v.pipe(
      v.picklist(CLAUSE_LIST_KINDS),
      v.description("List item kind when the paragraph is a list item"),
    ),
  ),
  numbering: v.optional(
    v.pipe(
      v.strictObject({
        kind: v.pipe(
          v.literal("levelOnly"),
          v.description("Set only the paragraph's list nesting depth"),
        ),
        ilvl: v.pipe(
          v.number(),
          v.integer(),
          v.minValue(LIMITS.clauseNumberingLevelMin),
          v.maxValue(LIMITS.clauseNumberingLevelMax),
          v.description("0-based list nesting depth for a list item"),
        ),
      }),
      v.description("List nesting depth for the paragraph"),
    ),
  ),
  is_directive: v.optional(
    v.pipe(
      v.boolean(),
      v.description("Whether the paragraph is a template directive marker"),
    ),
  ),
  directive_kind: v.optional(
    v.pipe(
      v.picklist(BLOCK_DIRECTIVE_KINDS),
      v.description("Directive kind when is_directive is set"),
    ),
  ),
  directive_expression: v.optional(
    v.pipe(
      v.string(),
      v.description("Directive expression for an if/each directive"),
    ),
  ),
});

const toClauseRun = (
  run: v.InferOutput<typeof clauseRunArgSchema>,
): ClauseRun => ({
  text: run.text,
  ...(run.bold === undefined ? {} : { bold: run.bold }),
  ...(run.italic === undefined ? {} : { italic: run.italic }),
});

/**
 * The MCP surface is snake_case; the persisted `ClauseParagraph` is camelCase.
 * Every target key is listed explicitly so a new schema key cannot reach the
 * persisted shape without a decision here.
 */
const toClauseParagraph = (
  paragraph: v.InferOutput<typeof clauseParagraphArgSchema>,
): ClauseParagraph => ({
  text: paragraph.text,
  ...(paragraph.style === undefined ? {} : { style: paragraph.style }),
  ...(paragraph.level === undefined ? {} : { level: paragraph.level }),
  ...(paragraph.runs === undefined
    ? {}
    : { runs: paragraph.runs.map(toClauseRun) }),
  ...(paragraph.list_kind === undefined
    ? {}
    : { listKind: paragraph.list_kind }),
  ...(paragraph.numbering === undefined
    ? {}
    : { numbering: paragraph.numbering }),
  ...(paragraph.is_directive === undefined
    ? {}
    : { isDirective: paragraph.is_directive }),
  ...(paragraph.directive_kind === undefined
    ? {}
    : { directiveKind: paragraph.directive_kind }),
  ...(paragraph.directive_expression === undefined
    ? {}
    : { directiveExpression: paragraph.directive_expression }),
});

const clauseBodyArgSchema = v.pipe(
  nonEmptyArraySchema(clauseParagraphArgSchema),
  v.description(
    "Ordered clause body paragraphs; required when creating. Each paragraph " +
      "carries text and optional formatting.",
  ),
);

const saveClauseArgsSchema = nullAsAbsent(
  v.pipe(
    v.strictObject({
      clause_id: v.optional(
        uuidInputSchema("Clause id to update; omit to create"),
      ),
      title: v.optional(
        v.pipe(
          clauseTitleSchema,
          v.description("Clause title; required when creating"),
        ),
      ),
      body: v.optional(clauseBodyArgSchema),
      expected_updated_at: v.optional(
        v.pipe(
          v.string(),
          v.description(
            "On update copy updatedAt from list_clauses with full detail",
          ),
        ),
      ),
      expected_body: v.optional(
        v.pipe(
          nonEmptyArraySchema(
            v.objectWithRest(
              {
                text: v.pipe(
                  v.string(),
                  v.description("Paragraph text from the read body"),
                ),
              },
              v.unknown(),
            ),
          ),
          v.description(
            "Body from your last read; update only if the current body still matches. On conflict, read the clause again before saving.",
          ),
        ),
      ),
      category_id: v.optional(
        v.pipe(
          v.nullable(v.pipe(v.string(), v.uuid())),
          v.description(
            "Category id to file the clause under; pass null to clear",
          ),
        ),
      ),
      language: v.optional(
        v.pipe(
          v.nullable(clauseLanguageTagSchema),
          v.description(
            "BCP-47 language tag for the clause; pass null to clear",
          ),
        ),
      ),
      description: v.optional(
        v.pipe(
          v.nullable(knowledgeLongTextSchema),
          v.description("Short clause description; pass null to clear"),
        ),
      ),
      usage_notes: v.optional(
        v.pipe(
          v.nullable(knowledgeLongTextSchema),
          v.description(
            "Guidance on when to use the clause; pass null to clear",
          ),
        ),
      ),
      metadata: v.optional(
        v.pipe(
          v.nullable(plainRecord(v.unknown())),
          v.description("Free-form metadata object; pass null to clear"),
        ),
      ),
      snapshot_version: v.optional(
        v.pipe(
          v.boolean(),
          v.description(
            "When updating, also append a version snapshot of the body",
          ),
        ),
      ),
    }),
    // Creating (no clause_id) requires a title.
    v.forward(
      v.partialCheck(
        [["clause_id"], ["title"]],
        ({ clause_id, title }) =>
          clause_id !== undefined || title !== undefined,
        "title is required to create a clause",
      ),
      ["title"],
    ),
    // Creating (no clause_id) requires a body.
    v.forward(
      v.partialCheck(
        [["clause_id"], ["body"]],
        ({ clause_id, body }) => clause_id !== undefined || body !== undefined,
        "body is required to create a clause",
      ),
      ["body"],
    ),
    v.forward(
      v.partialCheck(
        [["clause_id"], ["expected_updated_at"]],
        ({ clause_id, expected_updated_at }) =>
          clause_id === undefined || expected_updated_at !== undefined,
        "expected_updated_at is required to update a clause",
      ),
      ["expected_updated_at"],
    ),
    // A version snapshot only makes sense for an existing clause.
    v.forward(
      v.partialCheck(
        [["clause_id"], ["snapshot_version"]],
        ({ clause_id, snapshot_version }) =>
          clause_id !== undefined || snapshot_version === undefined,
        "snapshot_version only applies when updating a clause",
      ),
      ["snapshot_version"],
    ),
    // An update must request at least one change.
    v.forward(
      v.partialCheck(
        [["clause_id"], ["expected_body"]],
        ({ clause_id, expected_body }) =>
          clause_id !== undefined || expected_body === undefined,
        "expected_body only applies when updating a clause",
      ),
      ["expected_body"],
    ),
    v.partialCheck(
      [
        ["clause_id"],
        ["title"],
        ["body"],
        ["category_id"],
        ["language"],
        ["description"],
        ["usage_notes"],
        ["metadata"],
        ["snapshot_version"],
      ],
      (i) =>
        i.clause_id === undefined ||
        i.title !== undefined ||
        i.body !== undefined ||
        i.category_id !== undefined ||
        i.language !== undefined ||
        i.description !== undefined ||
        i.usage_notes !== undefined ||
        i.metadata !== undefined ||
        i.snapshot_version !== undefined,
      "Provide at least one field to change",
    ),
  ),
);

const handleSaveClauseTool: TypedMcpToolHandler<
  v.InferInput<typeof SAVE_CLAUSE_PROJECTION>
> = async ({ args, context }) => {
  const parsed = v.safeParse(saveClauseArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  const input = parsed.output;

  const clauseBody = input.body?.map(toClauseParagraph);

  const organizationId = context.organizationId;

  // Create branch.
  if (input.clause_id === undefined) {
    if (!hasEffectiveAuthority(context, { clause: ["create"] })) {
      return errorResult("Forbidden");
    }
    // The schema guarantees title and body are present on create. Bind title
    // in the narrowed scope: inside the closure below TypeScript would
    // otherwise widen input.title back to string | undefined.
    const { title } = input;
    if (title === undefined) {
      return structuredErrorResult({
        code: "validation_error",
        message: "title is required to create a clause",
        issues: [
          {
            path: "title",
            message: "title is required to create a clause",
            reason: AGENT_INPUT_REFUSAL_REASON.missing,
          },
        ],
        hint: "Provide 'title' when clause_id is omitted (create mode).",
      });
    }
    if (clauseBody === undefined) {
      return structuredErrorResult({
        code: "validation_error",
        message: "body is required to create a clause",
        issues: [
          {
            path: "body",
            message: "body is required to create a clause",
            reason: AGENT_INPUT_REFUSAL_REASON.missing,
          },
        ],
        hint: "Provide 'body' when clause_id is omitted (create mode).",
      });
    }
    const created = await Result.gen(() =>
      createClauseHandler({
        safeDb: context.safeDb,
        organizationId,
        userId: context.userId,
        recordAuditEvent: context.recordAuditEvent,
        body: {
          title,
          body: clauseBody,
          ...(input.category_id
            ? { categoryId: brandPersistedClauseCategoryId(input.category_id) }
            : {}),
          ...(input.language ? { language: input.language } : {}),
          ...(input.description !== undefined && input.description !== null
            ? { description: input.description }
            : {}),
          ...(input.usage_notes !== undefined && input.usage_notes !== null
            ? { usageNotes: input.usage_notes }
            : {}),
          ...(input.metadata ? { metadata: input.metadata } : {}),
        },
      }),
    );
    if (Result.isError(created)) {
      return internalFailureResult(
        created.error,
        "mcp.handleSaveClauseTool.created_error",
      );
    }
    return toolDataResult(
      projectionPayload(SAVE_CLAUSE_PROJECTION, {
        clauseId: created.value.id,
      }),
    );
  }

  // Update branch. Bind clauseId in the narrowed scope: inside the closure below
  // TypeScript would otherwise widen input.clause_id back to string | undefined.
  if (!hasEffectiveAuthority(context, { clause: ["update"] })) {
    return errorResult("Forbidden");
  }
  const clauseId = brandPersistedClauseId(input.clause_id);
  const updated = await Result.gen(() =>
    updateClauseHandler({
      safeDb: context.safeDb,
      organizationId,
      clauseId,
      editorId: context.userId,
      recordAuditEvent: context.recordAuditEvent,
      body: {
        expectedUpdatedAt:
          input.expected_updated_at ??
          panic("A library update requires its version"),
        ...(input.title === undefined ? {} : { title: input.title }),
        ...(clauseBody === undefined ? {} : { body: clauseBody }),
        ...(input.expected_body === undefined
          ? {}
          : { expectedBody: normalizeClauseBody(input.expected_body) }),
        ...(input.category_id === undefined
          ? {}
          : {
              categoryId:
                input.category_id === null
                  ? null
                  : brandPersistedClauseCategoryId(input.category_id),
            }),
        ...(input.language === undefined ? {} : { language: input.language }),
        ...(input.description === undefined
          ? {}
          : { description: input.description }),
        ...(input.usage_notes === undefined
          ? {}
          : { usageNotes: input.usage_notes }),
        ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
        ...(input.snapshot_version === undefined
          ? {}
          : { snapshotVersion: input.snapshot_version }),
      },
    }),
  );
  if (Result.isError(updated)) {
    return internalFailureResult(
      updated.error,
      "mcp.handleSaveClauseTool.updated_error",
    );
  }
  return toolDataResult(
    projectionPayload(SAVE_CLAUSE_PROJECTION, {
      clauseId: updated.value.id,
    }),
  );
};

// --- delete_clause ------------------------------------------------------

const deleteClauseArgsSchema = nullAsAbsent(
  v.strictObject({
    clause_id: uuidInputSchema("Clause id to delete"),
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

const handleDeleteClauseTool: TypedMcpToolHandler<
  v.InferInput<typeof DELETED_TRUE_PROJECTION>
> = async ({ args, context }) => {
  if (!hasEffectiveAuthority(context, { clause: ["delete"] })) {
    return errorResult("Forbidden");
  }

  const parsed = v.safeParse(deleteClauseArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }

  const deleted = await Result.gen(() =>
    deleteClauseHandler({
      safeDb: context.safeDb,
      organizationId: context.organizationId,
      clauseId: brandPersistedClauseId(parsed.output.clause_id),
      recordAuditEvent: context.recordAuditEvent,
    }),
  );
  if (Result.isError(deleted)) {
    return internalFailureResult(
      deleted.error,
      "mcp.handleDeleteClauseTool.deleted_error",
    );
  }
  return toolDataResult(
    projectionPayload(DELETED_TRUE_PROJECTION, {
      deleted: true,
    }),
  );
};

// --- list_playbooks -----------------------------------------------------

const listPlaybooksArgsSchema = nullAsAbsent(
  v.strictObject({
    ids: listIdsInput(),
    detail: listDetailInput(),
    limit: v.optional(
      v.pipe(
        positiveIntegerSchema(LIMITS.playbookDefinitionsPageSizeMax),
        v.description("Max playbooks to return"),
      ),
    ),
    cursor: cursorInput({
      description: "nextCursor from the previous page",
    }),
  }),
);

type ListedPlaybook = v.InferInput<
  typeof LIST_PLAYBOOKS_PROJECTION
>["items"][number];

/** What a full read adds to its one playbook: the whole definition. */
const readPlaybookDetail = async ({
  context,
  playbookId,
}: {
  context: AuthorizedMcpRequestContext;
  playbookId: SafeId<"playbookDefinition">;
}): Promise<
  | {
      ok: true;
      value: NonNullable<ListedPlaybook["detail"]>;
      textFields: McpStructuredTextField[];
    }
  | { ok: false; refusal: ReturnType<typeof internalFailureResult> }
> => {
  const organizationId = context.organizationId;
  const result = await Result.gen(() =>
    getPlaybookDefinitionHandler({
      safeDb: context.safeDb,
      organizationId,
      playbookId,
    }),
  );
  if (Result.isError(result)) {
    return {
      ok: false,
      refusal: internalFailureResult(
        result.error,
        "mcp.readPlaybookDetail.result_error",
      ),
    };
  }
  // Remove the sources the caller cannot read before the payload is used
  // anywhere else. Chat creates a ref for each source, and a ref adds the
  // source's matter to the thread's observed scope.
  const readableSources = await readablePositionSources({
    safeDb: context.safeDb,
    entityIds: positionSourceEntityIds(
      positionSources(result.value.positions.items),
    ),
    accessibleWorkspaceIds: context.accessibleWorkspaceIds,
  });
  if (Result.isError(readableSources)) {
    return {
      ok: false,
      refusal: internalFailureResult(
        readableSources.error,
        "mcp.readPlaybookDetail.readableSources_error",
      ),
    };
  }
  // The definition is forwarded verbatim, so a bare `satisfies` gets no
  // excess-property check below the top level: a field added to
  // `positionSchema` would typecheck here and fail the strict parse in chat.
  const value = {
    ...result.value,
    positions: {
      version: result.value.positions.version,
      items: withReadableSources(
        result.value.positions.items,
        readableSources.value,
      ),
    },
  };
  return {
    ok: true,
    value,
    // Collected from the very object the page's one record then carries.
    textFields: runTextFieldSpecs(
      playbookPageDetailTextFieldSpecs(organizationId),
      { items: [{ detail: value }] },
    ),
  };
};

const handleListPlaybooksTool: TypedMcpToolHandler<
  v.InferInput<typeof LIST_PLAYBOOKS_PROJECTION>
> = async ({ args, context }) => {
  if (!hasEffectiveAuthority(context, { workspace: ["read"] })) {
    return errorResult("Forbidden");
  }

  const parsed = v.safeParse(listPlaybooksArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  const input = parsed.output;
  const selection = resolveListSelection(input);
  if (!selection.ok) {
    return selection.refusal;
  }

  let detail: ListedPlaybook["detail"];
  let detailTextFields: McpStructuredTextField[] = [];
  if (selection.full !== undefined) {
    const read = await readPlaybookDetail({
      context,
      playbookId: brandPersistedPlaybookDefinitionId(selection.full),
    });
    if (!read.ok) {
      return read.refusal;
    }
    detail = read.value;
    detailTextFields = read.textFields;
  }

  const organizationId = context.organizationId;
  const listed = await Result.gen(() =>
    listPlaybookDefinitionsPage({
      safeDb: context.safeDb,
      organizationId,
      ids: selection.ids?.map((id) => brandPersistedPlaybookDefinitionId(id)),
      query: {
        ...(input.limit === undefined ? {} : { limit: input.limit }),
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
      },
    }),
  );
  if (Result.isError(listed)) {
    return internalFailureResult(
      listed.error,
      "mcp.handleListPlaybooksTool.listed_error",
    );
  }
  let items: ListedPlaybook[] = listed.value.items.map(withoutLibraryEditor);
  if (selection.full !== undefined) {
    // A full read answers the one playbook it names, or says it is not there.
    const found = fullReadPage(items, selection.full);
    if (found === undefined || detail === undefined) {
      return notFoundResult("Playbook not found");
    }
    // The row is the detail's own snapshot. The listing runs as a later
    // query, so its updatedAt can be newer than the positions the detail
    // holds, and a save checked against it would pass over the edit between.
    items = [
      {
        id: detail.id,
        name: detail.name,
        description: detail.description,
        status: detail.status,
        createdAt: detail.createdAt,
        updatedAt: detail.updatedAt,
        detail,
      },
    ];
  }

  const payload = projectionPayload(LIST_PLAYBOOKS_PROJECTION, {
    whenToUse:
      "For contract review, match the description and check the scope with detail full. Review only the requested document unless the user asks for a matter-wide review.",
    whenNotToUse:
      "Skip playbooks for drafting or summarizing. Never substitute a matter-wide run for an unavailable single-document review.",
    items,
    nextCursor: listed.value.nextCursor,
  });
  const textFields = [
    ...runTextFieldSpecs(playbookListTextFieldSpecs(organizationId), payload),
    ...detailTextFields,
  ];

  return structuredEgressPlan({ payload, textFields });
};

// --- save_playbook ------------------------------------------------------

const PLAYBOOK_PERSPECTIVES = ["buyer", "seller", "neutral"] as const;

const savePlaybookArgsSchema = nullAsAbsent(
  v.pipe(
    v.strictObject({
      playbook_id: v.optional(
        uuidInputSchema("Playbook id to update; omit to create"),
      ),
      expected_updated_at: v.optional(
        v.pipe(
          v.string(),
          v.description(
            "On update copy updatedAt from list_playbooks or save_playbook",
          ),
        ),
      ),
      name: v.optional(
        v.pipe(
          displayNameSchema(),
          v.description("Playbook name; required when creating"),
        ),
      ),
      description: v.optional(
        v.pipe(
          knowledgeLongTextSchema,
          v.description("What the playbook reviews and for whom"),
        ),
      ),
      scope: v.optional(
        v.pipe(
          v.strictObject({
            document_type_key: v.optional(
              v.pipe(
                documentTypeKeySchema,
                v.description("Only from document-types.list; never guess"),
              ),
            ),
            perspective: v.optional(
              v.pipe(
                v.picklist(PLAYBOOK_PERSPECTIVES),
                v.description(
                  "Omit for other roles such as recipient, controller or customer",
                ),
              ),
            ),
          }),
          v.description("Omit fields to retain"),
        ),
      ),
      positions: v.optional(
        v.pipe(
          v.array(playbookPositionInputSchema),
          v.maxLength(POSITION_LIMITS.positionsMaxItems),
          v.description(
            "Each source_id replaces one whole position. Unlisted positions stay",
          ),
        ),
      ),
      remove_source_ids: v.optional(
        v.pipe(
          v.array(uuidInputSchema("sourceId of a stored position")),
          v.maxLength(POSITION_LIMITS.positionsMaxItems),
          v.description("Stored positions to delete; update only"),
        ),
      ),
    }),
    // Creating (no playbook_id) requires a name.
    v.forward(
      v.partialCheck(
        [["playbook_id"], ["name"]],
        ({ playbook_id, name }) =>
          playbook_id !== undefined || name !== undefined,
        "name is required to create a playbook",
      ),
      ["name"],
    ),
    // The merge reads the stored playbook outside the row lock, so the token
    // is what keeps an update from overwriting an edit made since the read.
    v.forward(
      v.partialCheck(
        [["playbook_id"], ["expected_updated_at"]],
        ({ playbook_id, expected_updated_at }) =>
          playbook_id === undefined || expected_updated_at !== undefined,
        "expected_updated_at is required to update a playbook; read it with " +
          'list_playbooks, ids and detail "full"',
      ),
      ["expected_updated_at"],
    ),
    // A new playbook has no stored positions to remove.
    v.forward(
      v.partialCheck(
        [["playbook_id"], ["remove_source_ids"]],
        ({ playbook_id, remove_source_ids }) =>
          playbook_id !== undefined || remove_source_ids === undefined,
        "remove_source_ids only applies when updating a playbook",
      ),
      ["remove_source_ids"],
    ),
    // An update must request at least one change.
    v.partialCheck(
      [
        ["playbook_id"],
        ["name"],
        ["description"],
        ["scope"],
        ["positions"],
        ["remove_source_ids"],
      ],
      (i) =>
        i.playbook_id === undefined ||
        i.name !== undefined ||
        i.description !== undefined ||
        i.scope !== undefined ||
        i.positions !== undefined ||
        i.remove_source_ids !== undefined,
      "Provide at least one field to change",
    ),
  ),
);

type SavePlaybookScopeInput = NonNullable<
  v.InferOutput<typeof savePlaybookArgsSchema>["scope"]
>;

/**
 * A scope field the call names is written; one it omits keeps its stored
 * value. `trigger` turns on automatic routing, so it stays an editor decision
 * and is only ever carried over.
 */
const toPlaybookScope = ({
  stored,
  input,
}: {
  stored: PlaybookScope | null;
  input: SavePlaybookScopeInput | undefined;
}): PlaybookScope | null => {
  if (input === undefined) {
    return stored;
  }
  const documentTypeKey = input.document_type_key ?? stored?.documentTypeKey;
  const perspective = input.perspective ?? stored?.perspective;
  const scope = {
    ...(documentTypeKey === undefined ? {} : { documentTypeKey }),
    ...(perspective === undefined ? {} : { perspective }),
    ...(stored?.trigger !== undefined ? { trigger: stored.trigger } : {}),
  };
  // An unscoped playbook is stored as null, never as an empty object.
  return Object.keys(scope).length === 0 ? null : scope;
};

const NO_POSITION_INPUTS: readonly PlaybookPositionInput[] = [];
const NO_SOURCE_IDS: readonly string[] = [];

const SAVE_PLAYBOOK_REREAD_HINT =
  'Call list_playbooks with ids and detail "full" to read the current positions and ' +
  "updatedAt, then call save_playbook again with that updatedAt as " +
  "expected_updated_at and only the positions you are changing.";

/** Total: a new refusal cannot land without the next step it tells a model. */
const PLAYBOOK_MERGE_ISSUE_HINTS = {
  unknown_source_id:
    'Read the playbook with list_playbooks, ids and detail "full", and copy the ' +
    "position's sourceId; omit source_id to add a new position.",
  duplicate_source_id:
    "Send each stored position at most once per call, with all of its changes.",
  duplicate_issue:
    "To change that position, resend this entry with its sourceId as " +
    "source_id; to add a separate position, give it a different issue.",
  reference_standard:
    "Tell the user to edit this position in the playbook editor.",
  mode_change:
    "Change mode in the playbook editor to keep this position's sourceId.",
  too_many_positions:
    "Remove positions with remove_source_ids before adding more.",
  empty_tiers:
    "Resend this entry with at least one acceptable or not_acceptable rule, " +
    "a fallback entry, or ideal wording; a position that only captures a " +
    "value takes mode extract.",
  unreadable_source:
    "Resend this entry with sources holding only document ids returned by " +
    "list_documents or a search in this conversation, or without sources.",
  too_many_sources: "Resend this entry with fewer sources.",
} as const satisfies Record<PlaybookMergeIssueCode, string>;

const toSavePlaybookIssues = (issues: readonly PlaybookMergeIssue[]) =>
  issues.map(({ code, path, message }) => ({
    code,
    path,
    message,
    hint: PLAYBOOK_MERGE_ISSUE_HINTS[code],
  }));

/** Every entry was refused and nothing else changed: there is nothing to save. */
const savePlaybookRefusedResult = (issues: readonly PlaybookMergeIssue[]) =>
  structuredErrorResult({
    code: "validation_error",
    message: "No position in this call could be saved",
    issues: refusalIssues(
      issues.map(({ path, message }) => ({
        path,
        message,
        reason: AGENT_INPUT_REFUSAL_REASON.notAdmitted,
      })),
    ),
    hint: [
      ...new Set(issues.map(({ code }) => PLAYBOOK_MERGE_ISSUE_HINTS[code])),
    ].join(" "),
  });

/**
 * Carries the current token so a call that only adds positions can retry
 * without a read: an editor autosaving between model turns makes this routine.
 */
const savePlaybookConflictResult = (currentUpdatedAt: string) =>
  structuredErrorResult({
    code: "conflict",
    message:
      "The playbook changed since it was read, so nothing was saved. Its " +
      `current updatedAt is ${currentUpdatedAt}`,
    hint:
      "If this call only adds positions, call save_playbook again with " +
      `expected_updated_at ${currentUpdatedAt}. ` +
      "If it changes or removes stored positions, someone may have edited " +
      `them: ${SAVE_PLAYBOOK_REREAD_HINT}`,
  });

/**
 * The two refusals of the shared create and update paths an agent can act on,
 * given the step that acts on them; anything else takes the common sink.
 */
const playbookInputRefusals = new Map([
  [
    DOCUMENT_TYPE_NOT_FOUND_MESSAGE,
    {
      path: "scope.document_type_key",
      hint: "Leave scope.document_type_key out and save again. Valid keys come from the document-types.list capability.",
    },
  ],
  [
    REFERENCED_CLAUSE_NOT_FOUND,
    {
      path: "positions[].tiers.ideal.clause_id",
      hint: "Nothing was saved. Use list_clauses to choose a clause in this organization, or replace the link with inline wording.",
    },
  ],
  [
    REFERENCED_CLAUSE_VERSION_NOT_FOUND,
    {
      path: "positions[].tiers.ideal.clause_version",
      hint: 'Nothing was saved. Read the clause with list_clauses and detail "full" for valid version numbers, or omit clause_version to follow the latest.',
    },
  ],
]);

const savePlaybookFailureResult = (error: unknown) => {
  if (HandlerError.is(error) && error.status === 409) {
    return structuredErrorResult({
      code: "conflict",
      message: "The playbook changed since it was read, so nothing was saved",
      hint: SAVE_PLAYBOOK_REREAD_HINT,
    });
  }
  if (HandlerError.is(error)) {
    const refusal = playbookInputRefusals.get(error.message);
    if (refusal !== undefined) {
      return structuredErrorResult({
        code: "validation_error",
        message: error.message,
        issues: [
          {
            path: refusal.path,
            message: error.message,
            reason: AGENT_INPUT_REFUSAL_REASON.notAdmitted,
          },
        ],
        hint: refusal.hint,
      });
    }
  }
  return internalFailureResult(error, "mcp.savePlaybookFailureResult.error");
};

const loadOrgSettings = async (context: AuthorizedMcpRequestContext) => {
  const reader = {
    organizationId: context.organizationId,
    userId: context.userId,
  };
  return await (context.testDependencies?.loadOrgSettingsForAuth?.(reader) ??
    context.scopedDb(async (tx) => await loadOrgSettingsForAuth(tx, reader)));
};

type SavePlaybookUpdateFailureOptions = {
  context: AuthorizedMcpRequestContext;
  error: unknown;
  playbookId: ReturnType<typeof brandPersistedPlaybookDefinitionId>;
};

/** A stale token is answered with the token now stored, read after the refusal. */
const savePlaybookUpdateFailureResult = async ({
  context,
  error,
  playbookId,
}: SavePlaybookUpdateFailureOptions) => {
  if (!HandlerError.is(error) || error.status !== 409) {
    return savePlaybookFailureResult(error);
  }
  const current = await Result.gen(() =>
    getPlaybookDefinitionHandler({
      safeDb: context.safeDb,
      organizationId: context.organizationId,
      playbookId,
    }),
  );
  if (Result.isError(current)) {
    return internalFailureResult(
      current.error,
      "mcp.savePlaybookUpdateFailureResult.current_error",
    );
  }
  return savePlaybookConflictResult(current.value.updatedAt);
};

/**
 * Looks up, in one query, every document the merge for a save needs: the
 * document ids in the call and the sources already stored. Returns a map
 * keyed by document id; ids the caller cannot read are not in it.
 */
const readSavePlaybookSources = async ({
  context,
  positions,
  stored,
}: {
  context: AuthorizedMcpRequestContext;
  positions: readonly PlaybookPositionInput[];
  stored: readonly Position[];
}) => {
  const entityIds = new Set(positionSourceEntityIds(positionSources(stored)));
  for (const position of positions) {
    for (const entityId of arrayOrEmpty(position.sources)) {
      entityIds.add(brandPersistedEntityId(entityId));
    }
  }
  const readable = await readablePositionSources({
    safeDb: context.safeDb,
    entityIds: [...entityIds],
    accessibleWorkspaceIds: context.accessibleWorkspaceIds,
  });
  return readable.map(
    (sources) =>
      new Map<string, PositionSource>(
        sources.map(({ entityId, workspaceId }) => [
          entityId,
          { entityId, workspaceId },
        ]),
      ),
  );
};

/** A playbook save's ask derivations, admitted inside the tool call's action. */
const playbookDerivationAdmitter = (context: AuthorizedMcpRequestContext) =>
  createModelActionAdmitter({
    organizationId: context.organizationId,
    userId: context.userId,
    organizationStateDb: context.scopedDb,
    actionKind: "playbooks.derive-ask",
  });

const missingPlaybookName = () =>
  structuredErrorResult({
    code: "validation_error",
    message: "name is required to create a playbook",
    issues: [
      {
        path: "name",
        message: "name is required to create a playbook",
        reason: AGENT_INPUT_REFUSAL_REASON.missing,
      },
    ],
    hint: "Provide 'name' when playbook_id is omitted (create mode).",
  });

const handleSavePlaybookTool: TypedMcpToolHandler<
  v.InferInput<typeof SAVE_PLAYBOOK_PROJECTION>
> = async ({ args, context }) => {
  const parsed = v.safeParse(savePlaybookArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  const input = parsed.output;
  const organizationId = context.organizationId;
  // A call that only renames, rescopes, or removes names no positions.
  const positions = input.positions ?? NO_POSITION_INPUTS;

  if (input.playbook_id === undefined) {
    if (!hasEffectiveAuthority(context, { playbook: ["create"] })) {
      return errorResult("Forbidden");
    }
    // The schema guarantees a name on create; bind it in the narrowed scope.
    const { name } = input;
    if (name === undefined) {
      return missingPlaybookName();
    }
    const readableSources = await readSavePlaybookSources({
      context,
      positions,
      stored: [],
    });
    if (Result.isError(readableSources)) {
      return internalFailureResult(
        readableSources.error,
        "mcp.createPlaybook.readSources",
      );
    }
    const merged = mergePlaybookPositions({
      stored: [],
      positions,
      removeSourceIds: NO_SOURCE_IDS,
      readableSources: readableSources.value,
      mintId: () => Bun.randomUUIDv7(),
    });
    if (merged.issues.length > 0 && merged.written.length === 0) {
      return savePlaybookRefusedResult(merged.issues);
    }
    const orgSettings = await loadOrgSettings(context);
    const scope = toPlaybookScope({ stored: null, input: input.scope });
    const created = await Result.gen(() =>
      createPlaybookDefinitionHandler({
        admitModelAction: playbookDerivationAdmitter(context),
        safeDb: context.safeDb,
        organizationId,
        accessibleWorkspaceIds: context.accessibleWorkspaceIds,
        ...orgSettings,
        editorId: context.userId,
        recordAuditEvent: context.recordAuditEvent,
        body: {
          name,
          ...(input.description === undefined
            ? {}
            : { description: input.description }),
          ...(scope === null ? {} : { scope }),
          positions: { version: 3, items: merged.items },
        },
        origin: { type: "authored" },
      }),
    );
    if (Result.isError(created)) {
      return savePlaybookFailureResult(created.error);
    }
    // The next save's token: create returns an id only, and minting a second
    // timestamp here would not be the stored one.
    const stored = await Result.gen(() =>
      getPlaybookDefinitionHandler({
        safeDb: context.safeDb,
        organizationId,
        playbookId: created.value.id,
      }),
    );
    if (Result.isError(stored)) {
      return internalFailureResult(
        stored.error,
        "mcp.createPlaybook.readStored",
      );
    }
    const payload = projectionPayload(SAVE_PLAYBOOK_PROJECTION, {
      playbookId: created.value.id,
      updatedAt: stored.value.updatedAt,
      positionCount: merged.items.length,
      positions: merged.written,
      removed: [],
      issues: toSavePlaybookIssues(merged.issues),
    });
    return toolDataResult(payload);
  }

  if (!hasEffectiveAuthority(context, { playbook: ["update"] })) {
    return errorResult("Forbidden");
  }
  const playbookId = brandPersistedPlaybookDefinitionId(input.playbook_id);
  const stored = await Result.gen(() =>
    getPlaybookDefinitionHandler({
      safeDb: context.safeDb,
      organizationId,
      playbookId,
    }),
  );
  if (Result.isError(stored)) {
    return internalFailureResult(stored.error, "mcp.updatePlaybook.readStored");
  }
  const readableSources = await readSavePlaybookSources({
    context,
    positions,
    stored: stored.value.positions.items,
  });
  if (Result.isError(readableSources)) {
    return internalFailureResult(
      readableSources.error,
      "mcp.updatePlaybook.readSources",
    );
  }
  const merged = mergePlaybookPositions({
    stored: stored.value.positions.items,
    positions,
    removeSourceIds: input.remove_source_ids ?? NO_SOURCE_IDS,
    readableSources: readableSources.value,
    mintId: () => Bun.randomUUIDv7(),
  });
  const changesDefinition =
    input.name !== undefined ||
    input.description !== undefined ||
    input.scope !== undefined;
  if (
    merged.issues.length > 0 &&
    merged.written.length === 0 &&
    merged.removedSourceIds.length === 0 &&
    !changesDefinition
  ) {
    return savePlaybookRefusedResult(merged.issues);
  }

  const name = input.name ?? stored.value.name;
  const description = input.description ?? stored.value.description;
  const scope = toPlaybookScope({
    stored: stored.value.scope,
    input: input.scope,
  });
  // The replace resets the playbook to draft and clears its approval, so a
  // call that leaves every field as stored must not reach it.
  if (
    name === stored.value.name &&
    description === stored.value.description &&
    deepEquals(scope, stored.value.scope) &&
    deepEquals(merged.items, stored.value.positions.items)
  ) {
    const payload = projectionPayload(SAVE_PLAYBOOK_PROJECTION, {
      playbookId,
      updatedAt: stored.value.updatedAt,
      positionCount: merged.items.length,
      positions: [],
      removed: [],
      issues: toSavePlaybookIssues(merged.issues),
    });
    return toolDataResult(payload);
  }

  const orgSettings = await loadOrgSettings(context);
  const updated = await Result.gen(() =>
    updatePlaybookDefinitionHandler({
      admitModelAction: playbookDerivationAdmitter(context),
      safeDb: context.safeDb,
      organizationId,
      accessibleWorkspaceIds: context.accessibleWorkspaceIds,
      playbookId,
      ...orgSettings,
      editorId: context.userId,
      recordAuditEvent: context.recordAuditEvent,
      body: {
        name,
        ...(description === null ? {} : { description }),
        ...(scope === null ? {} : { scope }),
        positions: { version: 3, items: merged.items },
        expectedUpdatedAt:
          input.expected_updated_at ??
          panic("A library update requires its version"),
      },
    }),
  );
  if (Result.isError(updated)) {
    return await savePlaybookUpdateFailureResult({
      context,
      error: updated.error,
      playbookId,
    });
  }
  const payload = projectionPayload(SAVE_PLAYBOOK_PROJECTION, {
    playbookId,
    updatedAt: updated.value.updatedAt,
    positionCount: merged.items.length,
    positions: merged.written,
    removed: merged.removedSourceIds.map((sourceId) => ({ sourceId })),
    issues: toSavePlaybookIssues(merged.issues),
  });
  return toolDataResult(payload);
};

// --- run_playbook -------------------------------------------------------

const runPlaybookArgsSchema = nullAsAbsent(
  v.strictObject({
    matter_id: uuidInputSchema("Matter ID to run the playbook over."),
    playbook_id: uuidInputSchema("Playbook id to run"),
  }),
);

/**
 * A review whose workflow never started. Retryable by construction: the
 * materialized columns are upserted by playbook source id and left stale, so
 * calling the tool again maps back to the same columns and re-queues them
 * rather than materializing a second set.
 */
const workflowStartFailureResult = () =>
  structuredErrorResult({
    code: "internal_error",
    message: "Failed to start the review",
    hint: MCP_INTERNAL_ERROR_HINT,
    retryable: true,
  });

const handleRunPlaybookTool: TypedMcpToolHandler<
  v.InferInput<typeof RUN_PLAYBOOK_PROJECTION>
> = async ({ args, context }) => {
  if (!hasEffectiveAuthority(context, { playbook: ["apply"] })) {
    return errorResult("Forbidden");
  }

  const parsed = v.safeParse(runPlaybookArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }

  // A playbook run materializes columns in the matter, so the matter must be
  // active, matching the HTTP run route behind the active-only workspace group.
  const workspaceId = ensureActiveWorkspace({
    context,
    workspaceId: parsed.output.matter_id,
  });
  if (typeof workspaceId !== "string") {
    return workspaceId;
  }
  const organizationId = context.organizationId;
  const playbookId = brandPersistedPlaybookDefinitionId(
    parsed.output.playbook_id,
  );
  const recordAuditEvent = bindWorkspaceRecorder(context, workspaceId);

  // The columns are filled by an extraction, so the right to start one comes
  // before the first column.
  const authorized = await (
    context.testDependencies?.authorizeExtractionStart ??
    authorizeExtractionStart
  )({
    db: context.scopedDb,
    getOrgAISettings: async () => await loadOrgSettings(context),
    organizationId,
    serviceTier: "standard",
    userId: context.userId,
    workspaceId,
  });
  if (Result.isError(authorized)) {
    return internalFailureResult(
      authorized.error.answer,
      "mcp.handleRunPlaybookTool.start_not_allowed",
    );
  }

  // Mirror the HTTP run handler by calling exactly what it calls: pin the
  // playbook's approved snapshot, materialize its columns, and open one
  // durable review run per document, in one transaction. Usage is metered
  // downstream per extracted property by the workflow, not synchronously here
  // (the HTTP route defers metering the same way).
  const txResult = await context.safeDb(async (tx) => {
    const definition = await tx.query.playbookDefinitions.findFirst({
      where: {
        id: { eq: playbookId },
        organizationId: { eq: organizationId },
      },
      columns: { id: true, name: true, positions: true, scope: true },
    });
    if (!definition) {
      return {
        ok: false as const,
        status: 404 as const,
        message: "Playbook not found",
      };
    }
    return await openPlaybookRun({
      tx,
      workspaceId,
      organizationId,
      userId: context.userId,
      definition,
      latestApprovedVersion: await (
        context.testDependencies?.loadLatestApprovedVersion ??
        loadLatestApprovedVersion
      )({
        tx,
        organizationId,
        playbookDefinitionId: definition.id,
      }),
      projection: PLAYBOOK_RUN_PROJECTION.COLUMNS,
      recordAuditEvent,
      testDependencies: context.testDependencies,
    });
  });
  if (Result.isError(txResult)) {
    return internalFailureResult(
      txResult.error,
      "mcp.handleRunPlaybookTool.txResult_error",
    );
  }
  const outcome = txResult.value;
  if (!outcome.ok) {
    return internalFailureResult(
      new HandlerError(playbookRunFailureDetails(outcome)),
      "mcp.handleRunPlaybookTool.failure",
    );
  }

  const { tableRuns } = outcome;
  const report = projectionPayload(RUN_PLAYBOOK_PROJECTION, {
    runPropertyCount: outcome.materializedPropertyIds.length,
    documentsMatched:
      tableRuns.runs.length +
      tableRuns.skippedActiveCount +
      tableRuns.uncoveredCount,
    reviewsStarted: tableRuns.runs.length,
    skipped: {
      notDocx: tableRuns.skippedNotDocxCount,
      unclassified: tableRuns.skippedUnclassifiedCount,
      typeMismatch: tableRuns.skippedTypeMismatchCount,
      activeReview: tableRuns.skippedActiveCount,
      overLimit: tableRuns.uncoveredCount,
    },
  });
  if (outcome.materializedPropertyIds.length === 0) {
    return toolDataResult(report);
  }

  const started = await Result.tryPromise({
    try: async () =>
      await (context.testDependencies?.startWorkflow ?? startWorkflow)({
        authority: authorized.value,
        scopedDb: context.scopedDb,
        propertyIds: outcome.materializedPropertyIds,
        extractionRunStore: requestExtractionRunStore,
        recordAuditEvent,
      }),
    catch: (cause) => cause,
  });
  if (Result.isError(started)) {
    captureError(
      started.error,
      handlerErrorContext("mcp.handleRunPlaybookTool.started_error", {
        workspaceId,
      }),
    );
    return workflowStartFailureResult();
  }
  // The queue reports an enqueue failure in band (having already captured the
  // cause), so a success envelope here would promise an agent a review nothing
  // drives.
  const startError = playbookRunStartError(started.value.status);
  if (startError !== null) {
    return startError.status === 409
      ? internalFailureResult(
          startError,
          "mcp.handleRunPlaybookTool.start_refused",
        )
      : workflowStartFailureResult();
  }

  // Counted once the review is started, as the HTTP route counts it.
  const use = playbookRunUse(playbookId, outcome.tableRuns);
  await recordLibraryUsesAfterCommit({
    safeDb: context.safeDb,
    organizationId,
    userId: context.userId,
    uses: use === null ? [] : [use],
  });
  return toolDataResult(report);
};

export const KNOWLEDGE_TOOL_DEFINITIONS = [
  startDocumentReviewDefinition,
  readDocumentReviewDefinition,
  defineValibotMcpTool({
    consumesServices: false,
    annotations: {
      title: "List clauses",
      destructiveHint: false,
      readOnlyHint: true,
      openWorldHint: false,
    },
    description:
      "List the clause library for this organization (newest first), " +
      "optionally filtered by category_id or a text query; set " +
      "include_categories to also return the category tree. " +
      'detail "full" adds the clause\'s body, usage notes, ' +
      "variants, and version history; add version_id to read one version's " +
      "body instead.",
    inputSchema: listClausesArgsSchema,
    inputAbsence: {
      category_id: AGENT_INPUT_ABSENCE.noFilter,
    },
    access: "read",
    permissions: { type: "all", permissions: { workspace: ["read"] } },
    readClass: "tenant",
    anonymized: {
      exposure: "anonymize",
      textFields: LIST_CLAUSES_TEXT_FIELD_PATHS,
    },
    name: "list_clauses",
    scope: "stella:read",
  }),
  defineValibotMcpTool({
    consumesServices: false,
    description:
      "Create or update a library clause. Omit clause_id to create (title and " +
      "body required); include it and expected_updated_at to update. body contains ordered paragraphs. " +
      "Use balanced {% ... %} tags; keep num(), ref(), clause() and ai(adapt=true) " +
      "in the template body. Clear category_id, language, description, usage_notes " +
      "or metadata with null. Set snapshot_version true to append a body version " +
      "on update. Returns the clause id.",
    inputSchema: saveClauseArgsSchema,
    jsonSchemaProjectionWaiver: {
      ignoreActions: ["partial_check"],
      reason:
        "The CLI trust boundary does not interpret the create/update " +
        "cross-field dependencies; they remain authoritative in the runtime schema.",
    },
    annotations: {
      title: "Save clause",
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
        property: "clause_id",
        present: { operation: "update", permissions: { clause: ["update"] } },
        absent: { operation: "create", permissions: { clause: ["create"] } },
      },
    },
    anonymized: { exposure: "excluded", reason: "write" },
    name: "save_clause",
    scope: "stella:knowledge_write",
  }),
  defineValibotMcpTool({
    consumesServices: false,
    annotations: {
      title: "Delete clause",
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
      readOnlyHint: false,
    },
    description:
      "Permanently delete a clause and all its variants and versions from the " +
      "organization's clause library. This is irreversible.",
    inputSchema: deleteClauseArgsSchema,
    access: "write",
    accountAccess: "sandbox",
    permissions: { type: "all", permissions: { clause: ["delete"] } },
    anonymized: { exposure: "excluded", reason: "write" },
    destructiveBehavior: { type: "always" },
    name: "delete_clause",
    scope: "stella:knowledge_write",
  }),
  defineValibotMcpTool({
    consumesServices: false,
    annotations: {
      title: "List playbooks",
      destructiveHint: false,
      readOnlyHint: true,
      openWorldHint: false,
    },
    description:
      "List review playbooks before reviewing a contract, even if the request does not mention a playbook. " +
      'detail "full" adds the playbook\'s positions (the issues it ' +
      "reviews, their questions, tiered rules, and ideal language) and scope.",
    inputSchema: listPlaybooksArgsSchema,
    access: "read",
    permissions: { type: "all", permissions: { workspace: ["read"] } },
    readClass: "tenant",
    anonymized: {
      exposure: "anonymize",
      textFields: [
        ...deriveTextFieldPaths(playbookListTextFieldSpecs("")),
        ...deriveTextFieldPaths(playbookPageDetailTextFieldSpecs("")),
      ],
    },
    name: "list_playbooks",
    scope: "stella:read",
  }),
  defineValibotMcpTool({
    consumesServices: false,
    description:
      "Draft a playbook for approval. Create with name; update with playbook_id and " +
      "expected_updated_at. Entry issues allow partial saves; invalid links block all. " +
      `Returns id, updatedAt and sourceIds. Use the editor for ${Object.values(
        PLAYBOOK_EDITOR_FIELDS,
      )
        .flatMap((fields) => Object.values(fields))
        .join(
          ", ",
        )}, single-select options, mode changes, reference standards or conversion to rules, reordering and clearing document type or perspective.`,
    inputSchema: savePlaybookArgsSchema,
    inputNormalization: {
      "scope.perspective": { kind: AGENT_INPUT_NORMALIZATION_KIND.enum },
      "positions[].severity": { kind: AGENT_INPUT_NORMALIZATION_KIND.enum },
      "positions[].ask.answer_type": {
        kind: AGENT_INPUT_NORMALIZATION_KIND.enum,
      },
    },
    jsonSchemaProjectionWaiver: {
      ignoreActions: ["partial_check"],
      reason:
        "The CLI trust boundary does not interpret the create/update " +
        "cross-field dependencies; they remain authoritative in the runtime schema.",
    },
    annotations: {
      title: "Save playbook",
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
        property: "playbook_id",
        present: { operation: "update", permissions: { playbook: ["update"] } },
        absent: { operation: "create", permissions: { playbook: ["create"] } },
      },
    },
    anonymized: { exposure: "excluded", reason: "write" },
    name: "save_playbook",
    scope: "stella:knowledge_write",
  }),
  defineValibotMcpTool({
    consumesServices: true,
    description:
      "Run a matter-wide playbook review. For one document use run_document_review. " +
      "Adds columns to the matter table and starts asynchronous reviews. " +
      "Returns counts of matched documents (including active and over-limit), reviews started and skips by reason.",
    inputSchema: runPlaybookArgsSchema,
    annotations: {
      title: "Run playbook",
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
      readOnlyHint: false,
    },
    access: "write",
    accountAccess: "sandbox",
    permissions: { type: "all", permissions: { playbook: ["apply"] } },
    anonymized: { exposure: "excluded", reason: "write" },
    name: "run_playbook",
    scope: "stella:knowledge_write",
  }),
] as const satisfies readonly McpToolDefinition[];

export const KNOWLEDGE_TOOL_HANDLERS = {
  run_document_review: handleStartDocumentReviewTool,
  read_document_review: handleReadDocumentReviewTool,
  delete_clause: handleDeleteClauseTool,
  list_clauses: handleListClausesTool,
  list_playbooks: handleListPlaybooksTool,
  run_playbook: handleRunPlaybookTool,
  save_clause: handleSaveClauseTool,
  save_playbook: handleSavePlaybookTool,
} satisfies Record<
  (typeof KNOWLEDGE_TOOL_DEFINITIONS)[number]["name"],
  McpToolHandler
>;

export const KNOWLEDGE_TOOL_SET = defineMcpToolSet(
  KNOWLEDGE_TOOL_DEFINITIONS,
  KNOWLEDGE_TOOL_HANDLERS,
  {
    delete_clause: defineChatProjectionMcpToolOutput(DELETED_TRUE_PROJECTION),
    list_clauses: defineChatProjectionMcpToolOutput(LIST_CLAUSES_PROJECTION),
    list_playbooks: defineChatProjectionMcpToolOutput(
      LIST_PLAYBOOKS_PROJECTION,
    ),
    run_document_review: defineChatProjectionMcpToolOutput(
      START_DOCUMENT_REVIEW_PROJECTION,
    ),
    read_document_review: defineChatProjectionMcpToolOutput(
      READ_DOCUMENT_REVIEW_PROJECTION,
    ),
    run_playbook: defineChatProjectionMcpToolOutput(RUN_PLAYBOOK_PROJECTION),
    save_clause: defineChatProjectionMcpToolOutput(SAVE_CLAUSE_PROJECTION),
    save_playbook: defineChatProjectionMcpToolOutput(SAVE_PLAYBOOK_PROJECTION),
  },
);
