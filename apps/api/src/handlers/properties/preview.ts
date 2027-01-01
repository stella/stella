import { matchError, Result } from "better-result";
import * as v from "valibot";

import { toSafeDbError } from "@/api/db/safe-db";
import { propertyContentSchema } from "@/api/db/schema-validators";
import { loadOrgAISettings } from "@/api/lib/ai-config-loader";
import { aiHandlerError } from "@/api/lib/ai-error";
import {
  ACCOUNT_ACCESS,
  configuredModelAdmission,
  createSafeHandler,
} from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { arrayOrEmpty } from "@/api/lib/array";
import { createSafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import {
  DocumentTooLargeError,
  HandlerError,
} from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { createRequestBudget } from "@/api/lib/load/request-budget";
import {
  REQUEST_WORK_LIMIT_MS,
  requestTimeoutFor,
} from "@/api/lib/load/request-time-limits";
import { serializeAITool } from "@/api/lib/markdown/ai-tool";
import { getBatchGenerator } from "@/api/lib/workflow/generate-batch-provider";
import { readBatch } from "@/api/lib/workflow/generate-batch-shared";
import type { AIResult } from "@/api/lib/workflow/generate-batch-shared";
import type {
  BatchProperty,
  PropertyBatch,
} from "@/api/lib/workflow/get-execution-plan";

const previewableContentType = v.picklist([
  "text",
  "single-select",
  "multi-select",
  "date",
  "int",
]);

const optionSchema = v.object({
  color: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
  value: v.pipe(v.string(), v.minLength(1), v.maxLength(1000)),
});

const dependencySchema = v.object({
  dependsOnPropertyId: resourceIdSchema("property"),
});

const previewBodySchema = v.object({
  prompt: v.pipe(v.string(), v.minLength(1), v.maxLength(1000)),
  contentType: previewableContentType,
  entityId: resourceIdSchema("entity"),
  options: v.optional(v.pipe(v.array(optionSchema), v.maxLength(500))),
  dependencies: v.optional(
    v.pipe(v.array(dependencySchema), v.maxLength(LIMITS.propertiesCount)),
  ),
});

const PREVIEW_TIMEOUT_MS = REQUEST_WORK_LIMIT_MS;

const config = {
  effect: "write",
  contract: "patch",
  actionAdmission: { type: "handler", actionKind: "properties.preview" },
  contentDelivery: {
    type: "none",
    reason:
      "Returns parsed property preview data rather than stored-file bytes.",
  },
  description:
    "Run a column prompt against one document without creating the column or " +
    "storing anything, so a prompt can be tried before it is saved. Pass the " +
    "prompt, the value type, the entityId to run it against, any select " +
    "options, and the columns it depends on. Returns status ready with the " +
    "generated value, skipped when the dependency values are missing or " +
    "unusable on that document, unsupported when the document cannot be " +
    "processed, or empty when the model returned nothing. Consumes AI usage.",
  permissions: { property: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  requestTimeoutMs: requestTimeoutFor(PREVIEW_TIMEOUT_MS),
  // A model call runs even though nothing is persisted: an AI generation
  // kickoff is a write by the same rule as any other (see CapabilityAccess).
  access: "write",
  mcp: {
    type: "capability",
    reason: "workspace_schema",
    consumesServices: true,
  },
  body: previewBodySchema,
  requiresUsage: { actionType: "chat", modelTask: "short-text" },
} satisfies WorkspaceHandlerConfig;

type PreviewResponse =
  | { status: "ready"; content: AIResult["content"] }
  | { status: "unsupported" }
  | { status: "skipped" }
  | { status: "empty" };

const buildPreviewBatchProperty = (
  propertyId: BatchProperty["id"],
  body: v.InferOutput<typeof previewBodySchema>,
): BatchProperty => {
  const dependencies = arrayOrEmpty(body.dependencies).map((d) => ({
    dependsOnPropertyId: d.dependsOnPropertyId,
    condition: null,
  }));
  // Mirror the create/update path which converts mention HTML
  // to markdown before persistence so preview output reflects
  // what the saved property will run with.
  const serialized = serializeAITool({
    version: 1,
    type: "ai-model",
    prompt: body.prompt,
    dependencies,
  });
  const tool = {
    version: 1 as const,
    type: "ai-model" as const,
    prompt: serialized.prompt,
  };
  const base = {
    id: propertyId,
    status: "stale" as const,
    answerShape: "value" as const,
    tool,
  };

  if (
    body.contentType === "single-select" ||
    body.contentType === "multi-select"
  ) {
    return {
      ...base,
      content: {
        version: 1,
        type: body.contentType,
        options: arrayOrEmpty(body.options),
        fallback: null,
      },
      dependencies,
    };
  }

  return {
    ...base,
    content: { version: 1, type: body.contentType },
    dependencies,
  };
};

const previewProperty = createSafeHandler(
  config,
  async function* ({
    modelAdmission,
    safeDb,
    scopedDb,
    session,
    user,
    workspaceId,
    request,
    body,
  }) {
    const budget = createRequestBudget({
      workMs: PREVIEW_TIMEOUT_MS,
      signal: request.signal,
    });
    const selectOptionsValid =
      body.contentType === "single-select" ||
      body.contentType === "multi-select"
        ? v.is(propertyContentSchema, {
            version: 1,
            type: body.contentType,
            options: arrayOrEmpty(body.options),
            fallback: null,
          })
        : true;

    // Mirror the create handler: defence-in-depth validation that
    // every dependency property belongs to the current workspace.
    // scopedDb already scopes queries, but verifying explicitly keeps
    // the contract consistent across endpoints.
    const dependencyIds = [
      ...new Set(
        arrayOrEmpty(body.dependencies).map((d) => d.dependsOnPropertyId),
      ),
    ];

    const preload = yield* Result.await(
      safeDb(async (tx) => {
        const entity = await tx.query.entities.findFirst({
          where: {
            id: { eq: body.entityId },
            workspaceId: { eq: workspaceId },
          },
          columns: { currentVersionId: true },
        });
        if (!entity || entity.currentVersionId === null) {
          return { status: "entity-not-found" as const };
        }

        if (dependencyIds.length > 0) {
          const dependencyRows = await tx.query.properties.findMany({
            where: {
              id: { in: dependencyIds },
              workspaceId: { eq: workspaceId },
            },
            columns: { id: true },
            limit: dependencyIds.length,
          });
          if (dependencyRows.length !== dependencyIds.length) {
            return { status: "dependency-not-found" as const };
          }
        }

        if (!selectOptionsValid) {
          return { status: "invalid-select-options" as const };
        }

        const aiSettings = await loadOrgAISettings(tx, {
          organizationId: session.activeOrganizationId,
          userId: user.id,
        });

        return {
          status: "ok" as const,
          currentVersionId: entity.currentVersionId,
          aiSettings,
        };
      }),
    );

    if (preload.status === "entity-not-found") {
      return Result.err(
        new HandlerError({ status: 404, message: "Entity not found" }),
      );
    }
    if (preload.status === "dependency-not-found") {
      return Result.err(
        new HandlerError({
          status: 422,
          message: "Dependency property not found",
        }),
      );
    }
    if (preload.status === "invalid-select-options") {
      return Result.err(
        new HandlerError({
          status: 400,
          message: "Invalid select options",
        }),
      );
    }

    const { currentVersionId, aiSettings } = preload;
    if (Result.isError(aiSettings)) {
      return aiSettings;
    }
    const { orgAIConfig, managedAIResidency, promptCachingEnabled } =
      aiSettings.value;

    const propertyId = createSafeId<"property">();

    const batchProperty = buildPreviewBatchProperty(propertyId, body);

    const inputPropertyIds = dependencyIds;

    const batch: PropertyBatch = {
      id: "preview",
      inputs: inputPropertyIds,
      properties: [batchProperty],
    };

    const reading = yield* Result.await(
      budget.read(
        async () =>
          await Result.tryPromise({
            try: async () =>
              await readBatch({
                organizationId: session.activeOrganizationId,
                workspaceId,
                entityVersionId: currentVersionId,
                scopedDb,
                batch,
              }),
            catch: toSafeDbError,
          }),
      ),
    );

    const generateFn = getBatchGenerator();

    const generateResult = await generateFn({
      admission: configuredModelAdmission({ modelAdmission }),
      abortSignal: budget.signal,
      batch,
      reading,
      entityVersionId: currentVersionId,
      organizationId: session.activeOrganizationId,
      workspaceId,
      scopedDb,
      orgAIConfig,
      managedAIResidency,
      promptCachingEnabled,
      serviceTier: "standard",
      // Mirrors workflow-queue.ts's call to the same generator: without
      // this the preview call still runs the model but is never recorded
      // against usage, unlike every other caller of getBatchGenerator.
      usageMetering: {
        actionType: "chat",
        organizationId: session.activeOrganizationId,
        safeDb,
        serviceTier: "standard",
        userId: user.id,
        workspaceId,
      },
    });

    if (Result.isError(generateResult)) {
      // WorkflowValidationError: dependency fields are empty/unsupported
      // on this entity. That's a real "skipped" outcome the UI handles
      // gracefully; reserve 502 for actual integration failures.
      const skipped: boolean = matchError(generateResult.error, {
        WorkflowValidationError: () => true,
        WorkflowIntegrationError: () => false,
        DocumentTooLargeError: () => false,
      });
      if (skipped) {
        return Result.ok({ status: "skipped" } satisfies PreviewResponse);
      }
      // WorkflowIntegrationError carries the underlying AI provider
      // failure (if any) on its `cause` — classify against that so
      // quota/usage-limit errors propagate the right status to the UI.
      return Result.err(
        aiHandlerError(
          DocumentTooLargeError.is(generateResult.error)
            ? generateResult.error
            : generateResult.error.cause,
          {
            status: 502,
            message: "Preview generation failed",
          },
        ),
      );
    }

    const batchResult = generateResult.value;

    let response: PreviewResponse;
    if (batchResult.unsupportedPropertyIds.length > 0) {
      response = { status: "unsupported" };
    } else if (batchResult.skippedPropertyIds.length > 0) {
      response = { status: "skipped" };
    } else {
      const aiResult = batchResult.aiResults.at(0);
      response = aiResult
        ? { status: "ready", content: aiResult.content }
        : { status: "empty" };
    }

    return Result.ok(response);
  },
);

export default previewProperty;
