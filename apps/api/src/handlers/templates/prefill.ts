import { Result } from "better-result";
import * as v from "valibot";

import type { OwnedResult } from "@stll/api-contract/ai-execution";
import { DOCX_MIME_TYPE, PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { pushEach } from "@stll/collections";
import { mergeManifestWithDiscovery } from "@stll/docx-engine/template-manifest";

import type { SafeDb } from "@/api/db/safe-db-types";
import {
  buildPrefillTargets,
  mapPrefillResults,
  renderPrefillTargets,
} from "@/api/handlers/templates/prefill-fields";
import type {
  PrefillSuggestion,
  PrefillTarget,
} from "@/api/handlers/templates/prefill-fields";
import {
  type CustomerObjectDeps,
  customerObjectDeps,
} from "@/api/lib/ai-execution/customer-completion";
import { openMemberAction } from "@/api/lib/ai-execution/member-action";
import {
  ACCOUNT_ACCESS,
  admitFiniteAction,
  authorizeHandlerUsage,
  createSafeRootHandler,
  ownedActionMetering,
} from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import type { SafeId } from "@/api/lib/branded-types";
import { fileSchema, resourceIdSchema } from "@/api/lib/custom-schema";
import { formatDateInTimeZone } from "@/api/lib/date-format";
import { loadCurrentExtractedContents } from "@/api/lib/document-content-provenance";
import { deriveManifest } from "@/api/lib/docx/derived-manifest";
import { discoverTemplate } from "@/api/lib/docx/discover-template";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { scanUploadForHandler } from "@/api/lib/file-scan/scan-upload-handler";
import { readZipNameCodePage } from "@/api/lib/files/organization-zip-name-code-page";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import { createRequestBudget } from "@/api/lib/load/request-budget";
import type { RequestBudget } from "@/api/lib/load/request-budget";
import {
  REQUEST_WORK_LIMIT_MS,
  requestTimeoutFor,
} from "@/api/lib/load/request-time-limits";
import { type DocumentPrompt, documentPrompt } from "@/api/lib/prompt-safety";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";
import { parsePickedEntityIdsJson } from "@/api/lib/safe-id-boundaries";
import { sanitizeFilename } from "@/api/lib/sanitize-filename";
import { extractFileText } from "@/api/lib/search/extract-content";
import {
  readStoredTemplateFile,
  STORED_TEMPLATE_FILE_COLUMNS,
} from "@/api/lib/templates/stored-template-file";
import { authorizedWorkspaceIds } from "@/api/lib/workspaces/authorized-workspace-ids";

const MAX_PASTED_TEXT_CHARS = 100_000;
const MAX_PICKED_ENTITIES = 5;
const MAX_CHARS_PER_SOURCE = 30_000;
const MAX_TOTAL_SOURCE_CHARS = 90_000;

const prefillParamsSchema = v.object({
  templateId: resourceIdSchema("template"),
});

const prefillBodySchema = v.object({
  file: v.optional(
    fileSchema({ maxBytes: FILE_SIZE_LIMIT_BYTES.multipartDocument }),
  ),
  text: v.optional(v.pipe(v.string(), v.maxLength(MAX_PASTED_TEXT_CHARS))),
  entityIds: v.optional(v.pipe(v.string(), v.maxLength(2000))),
  timezone: v.optional(v.pipe(v.string(), v.maxLength(64))),
});

// strictObject + nullable-required members: OpenAI strict structured output
// rejects plain objects and optional properties.
/** Read by the structured-output role contract test. @public */
export const prefillOutputSchema = v.strictObject({
  fields: v.array(
    v.strictObject({
      id: v.string(),
      value: v.nullable(v.string()),
      sourceSnippet: v.nullable(v.string()),
    }),
  ),
});

const SYSTEM_PROMPT =
  "You prefill a legal document template from source material. For each " +
  "listed field, find its value in the sources. Copy values verbatim " +
  "wherever possible and never invent or guess a value that the sources do " +
  "not support; return null for fields the sources do not answer. " +
  "sourceSnippet is a short exact quote from the source that supports the " +
  "value (null when the value is null). Follow each field's format hint.";

const buildPrompt = (
  targets: readonly PrefillTarget[],
  sources: readonly PrefillSource[],
): DocumentPrompt => {
  const sourceBlocks = sources
    .map((source) => `--- Source: ${source.label} ---\n${source.text}`)
    .join("\n\n");
  return documentPrompt`Fields to prefill (answer by id):
${renderPrefillTargets(targets)}

Sources:
${sourceBlocks}`;
};

type PrefillSource = { label: string; text: string };

/** Cap each source and the combined total so a pathological document cannot
 *  blow up the prompt; later sources get whatever budget remains. */
const boundSources = (sources: PrefillSource[]): PrefillSource[] => {
  const bounded: PrefillSource[] = [];
  let used = 0;
  for (const source of sources) {
    const remaining = MAX_TOTAL_SOURCE_CHARS - used;
    if (remaining <= 0) {
      break;
    }
    const text = source.text
      .trim()
      .slice(0, Math.min(MAX_CHARS_PER_SOURCE, remaining));
    if (text === "") {
      continue;
    }
    bounded.push({ label: source.label, text });
    used += text.length;
  }
  return bounded;
};

type ReadUploadedSourceOptions = {
  budget: RequestBudget;
  file: File;
  organizationId: SafeId<"organization">;
  safeDb: SafeDb;
};

const readUploadedSource = async ({
  budget,
  file,
  organizationId,
  safeDb,
}: ReadUploadedSourceOptions) =>
  await Result.gen(async function* () {
    if (file.type !== DOCX_MIME_TYPE && file.type !== PDF_MIME_TYPE) {
      return Result.err(
        new HandlerError({
          status: 400,
          code: "document_format_unsupported",
          message: "Source file must be a DOCX or PDF document.",
        }),
      );
    }
    const scanned = yield* Result.await(
      scanUploadForHandler({
        bytes: await file.arrayBuffer(),
        declaredMimeType: file.type,
        fileName: sanitizeFilename(file.name),
      }),
    );
    const zipNameCodePage = yield* Result.await(
      safeDb(async (tx) => await readZipNameCodePage(tx, organizationId)),
    );
    const text = yield* (
      await Result.tryPromise({
        try: async () =>
          await extractFileText(
            scanned,
            { source: "template-prefill" },
            { signal: budget.signal, zipNameCodePage },
          ),
        catch: (cause) =>
          new HandlerError({
            status: 500,
            message: "Failed to read the source document",
            cause,
          }),
      })
    ).mapError(budget.explain);
    if (text === null || text.trim() === "") {
      // A read the budget cut short also comes back without text.
      yield* budget.remaining();
      return Result.err(
        new HandlerError({
          status: 422,
          code: "file_unreadable",
          message: "No text could be extracted from the source document.",
        }),
      );
    }
    return Result.ok<PrefillSource>({ label: file.name, text });
  });

type ReadPickedDocumentsOptions = {
  budget: RequestBudget;
  /** The picked entity ids as the form sends them: a JSON array. */
  pickedIds: string;
  getActiveWorkspaceIds: () => Promise<SafeId<"workspace">[]>;
  organizationId: SafeId<"organization">;
  safeDb: SafeDb;
};

/** The stored text of the picked documents in matters the member can open. */
const readPickedDocuments = async ({
  budget,
  pickedIds,
  getActiveWorkspaceIds,
  organizationId,
  safeDb,
}: ReadPickedDocumentsOptions) =>
  await Result.gen(async function* () {
    const entityIds = parsePickedEntityIdsJson(pickedIds, MAX_PICKED_ENTITIES);
    if (entityIds === null) {
      return Result.err(
        new HandlerError({
          status: 400,
          code: "validation_error",
          message: `'entityIds' must be a JSON array of at most ${String(MAX_PICKED_ENTITIES)} entity ids.`,
        }),
      );
    }

    if (entityIds.length === 0) {
      return Result.ok([]);
    }
    const workspaceIds = yield* Result.await(
      Result.tryPromise(async () => await getActiveWorkspaceIds()),
    );
    return await budget.read(
      async () =>
        await safeDb(async (tx) => {
          const permittedWorkspaceIds = (
            await authorizedWorkspaceIds(tx, { organizationId, workspaceIds })
          ).unwrap("The scoped workspace authorization read must succeed");
          return await loadCurrentExtractedContents(tx, {
            entityIds,
            organizationId,
            workspaceIds: permittedWorkspaceIds,
          });
        }),
    );
  });

// Suggestions that were written say where; a template without fields to fill
// asked no model.
type PrefillResult =
  OwnedResult<{ fields: PrefillSuggestion[] }> | { fields: []; ranOn?: never };

const config = {
  effect: "write",
  contract: "patch",
  contentDelivery: {
    type: "none",
    reason:
      "Processes template content and returns parsed data or saved-document metadata rather than stored-file bytes.",
  },
  description:
    "Suggest values for one stored template's fields from source material: " +
    "an uploaded DOCX or PDF, pasted text, or the stored extracted text of " +
    "up to five documents picked from a matter, in any combination. Returns " +
    "a suggestion per field with the snippet it came from; nothing is " +
    "written to the template and no document is filled. Pass timezone so " +
    "dates are anchored to your calendar day rather than the server's. " +
    "Consumes AI usage.",
  permissions: { template: ["use"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  requestTimeoutMs: requestTimeoutFor(REQUEST_WORK_LIMIT_MS),
  realtime: noResourceSetUpdates(
    "The suggested values go back to the caller and the template stays as it is.",
  ),
  access: "write",
  mcp: {
    type: "capability",
    reason: "template_authoring_ui",
    consumesServices: true,
  },
  // The only OPTIONAL file field in the catalog: `file` is one of three source
  // modes, so the capability stays invokable over JSON with `text` and/or
  // `entityIds`. Clients hide `file` from the JSON surface and refuse it when
  // supplied rather than passing a string to a handler expecting a `File`.
  transport: {
    type: "file-input",
    input: {
      field: "file",
      required: false,
      mediaTypes: [DOCX_MIME_TYPE, PDF_MIME_TYPE],
    },
    alternative: {
      type: "none",
      reason:
        "extracting from an uploaded document needs its bytes; the same call reads `text` or `entityIds` instead, which is why it stays invokable",
    },
  },
  params: prefillParamsSchema,
  body: prefillBodySchema,
} satisfies HandlerConfig;

/**
 * AI prefill for the template fill form: extract per-field values (plus the
 * supporting source snippet) from pasted text, one uploaded DOCX/PDF, and/or
 * documents already stored in matters the caller can access. Fields are
 * referenced by simple mapped ids in the model conversation; the response
 * maps them back to field paths. Nothing is filled server-side — the client
 * shows the proposals for review. Where the completion runs is supplied, so
 * that a proof can pass a fake computer.
 */
export const createPrefillTemplate = (
  completionDeps: (safeDb: SafeDb) => CustomerObjectDeps = customerObjectDeps,
) =>
  createSafeRootHandler(config, async function* (ctx) {
    const {
      safeDb,
      session,
      params,
      body,
      getOrgAISettings,
      getActiveWorkspaceIds,
      request,
      user,
    } = ctx;
    const budget = createRequestBudget({
      workMs: REQUEST_WORK_LIMIT_MS,
      signal: request.signal,
    });
    const organizationId = session.activeOrganizationId;
    const action = yield* Result.await(
      openMemberAction({
        budget,
        actionKind: "templates.prefill",
        task: "short-text",
        organizationId,
        userId: user.id,
        safeDb,
        getOrgAISettings,
        completionDeps,
      }),
    );
    const authorization = yield* Result.await(
      budget.read(
        async () =>
          await authorizeHandlerUsage({
            metering: ownedActionMetering({
              metering: { actionType: "chat", modelTask: "short-text" },
              orgAIConfig: action.settings.orgAIConfig,
              orgAIConfigStatus: action.settings.orgAIConfigStatus,
              storedChat: null,
            }),
            organizationId,
            orgAIConfig: action.settings.orgAIConfig,
            workspaceId: null,
            userId: user.id,
            safeDb,
          }),
      ),
    );

    const template = yield* Result.await(
      budget.read(
        async () =>
          await safeDb((tx) =>
            tx.query.templates.findFirst({
              where: {
                id: { eq: params.templateId },
                organizationId: { eq: organizationId },
              },
              columns: { ...STORED_TEMPLATE_FILE_COLUMNS, fileName: true },
            }),
          ),
      ),
    );
    if (!template) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: "template_not_found",
          message: "Template not found",
        }),
      );
    }

    const sources: PrefillSource[] = [];
    /** The matters the picked documents are in. */
    const sourceMatters = new Set<SafeId<"workspace">>();

    if (body.text !== undefined && body.text.trim() !== "") {
      sources.push({ label: "Pasted text", text: body.text });
    }

    if (body.file !== undefined) {
      const uploaded = yield* Result.await(
        readUploadedSource({ budget, file: body.file, organizationId, safeDb }),
      );
      sources.push(uploaded);
    }

    if (body.entityIds !== undefined) {
      const contentRows = yield* Result.await(
        readPickedDocuments({
          budget,
          pickedIds: body.entityIds,
          getActiveWorkspaceIds,
          organizationId,
          safeDb,
        }),
      );
      pushEach(
        sources,
        contentRows.map((row) => ({ label: row.name, text: row.text })),
      );
      for (const { workspaceId } of contentRows) {
        sourceMatters.add(workspaceId);
      }
    }

    const boundedSources = boundSources(sources);
    if (boundedSources.length === 0) {
      return Result.err(
        new HandlerError({
          status: 400,
          code: "validation_error",
          message: "Provide at least one source: text, a file, or documents.",
        }),
      );
    }

    // The template's fillable shape, merged from the embedded manifest and
    // marker discovery — the same field set the fill form renders.
    const templateFile = yield* (
      await readStoredTemplateFile({
        safeDb,
        organizationId,
        row: template,
        fileName: template.fileName,
        signal: budget.signal,
      })
    ).mapError(budget.explain);
    const targets = yield* Result.await(
      Result.tryPromise({
        try: async () => {
          const discovered = await discoverTemplate(templateFile);
          return buildPrefillTargets(
            mergeManifestWithDiscovery(deriveManifest(discovered), discovered),
          );
        },
        catch: (cause) =>
          new HandlerError({
            status: 500,
            message: "Failed to read the template",
            cause,
          }),
      }),
    );

    if (targets.length === 0) {
      return Result.ok<PrefillResult>({ fields: [] });
    }

    // Anchor relative dates in the sources ("as of today", deadlines) to the
    // user's calendar day (not UTC), so "today" near midnight resolves to the
    // date the user is actually on.
    const today = formatDateInTimeZone({ timezone: body.timezone ?? "UTC" });
    // Checked before the action is drawn: without time it cannot answer.
    yield* budget.remaining();
    return await authorization.execute(
      async () =>
        await Result.gen(() =>
          admitFiniteAction({
            actionKind: "templates.prefill",
            ctx,
            async *handler({ modelAdmission }) {
              const { object, ranOn } = yield* Result.await(
                action.generateObject({
                  admission: modelAdmission,
                  feature: "templates.prefill",
                  // The sources may span several matters.
                  workspaceId: null,
                  reads:
                    sourceMatters.size === 0
                      ? null
                      : {
                          workspaceIds: [...sourceMatters],
                          permissions: config.permissions,
                        },
                  cacheScopeKey: null,
                  system: `${SYSTEM_PROMPT}\nToday is ${today}.`,
                  prompt: buildPrompt(
                    targets,
                    boundedSources,
                  ) satisfies DocumentPrompt,
                  outputSchema: prefillOutputSchema,
                  serviceTier: "standard",
                  fallback: {
                    status: 500,
                    message: "Failed to extract values from the sources",
                  },
                }),
              );
              return Result.ok<PrefillResult>({
                fields: mapPrefillResults(targets, object.fields),
                ranOn,
              });
            },
          }),
        ),
    );
  });

export default createPrefillTemplate();
