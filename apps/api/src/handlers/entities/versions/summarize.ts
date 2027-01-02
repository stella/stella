import { Result } from "better-result";
import * as v from "valibot";

import { VERSION_NOTES_UNREAD_ERROR_CODE } from "@stll/api-contract";
import type { OwnedResult } from "@stll/api-contract/ai-execution";

import {
  loadEntityVersionDiffSources,
  loadEntityVersionNotes,
} from "@/api/handlers/entities/version-diff-sources";
import type { VersionSummaryCompletionDeps } from "@/api/lib/ai-change-summary";
import { customerCompletionDeps } from "@/api/lib/ai-execution/customer-completion";
import { aiWorkSettings } from "@/api/lib/ai-execution/member-ai-access";
import {
  ACCOUNT_ACCESS,
  configuredModelAdmission,
  createSafeHandler,
} from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import { summarizeVersionChange } from "@/api/lib/entity-versions/version-change-summary";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { createRequestBudget } from "@/api/lib/load/request-budget";
import {
  REQUEST_WORK_LIMIT_MS,
  requestTimeoutFor,
} from "@/api/lib/load/request-time-limits";

const config = {
  effect: "write",
  contract: "patch",
  actionAdmission: { type: "handler", actionKind: "versions.summarize" },
  contentDelivery: {
    type: "none",
    reason: "Returns a version summary rather than stored-file bytes.",
  },
  description:
    "Summarize in prose what changed between one document version and its " +
    "predecessor, footnotes and endnotes included, over the same " +
    "server-resolved text diff entities.versions.diff returns. Returns " +
    "summary null for identical versions, skipping the model call entirely. " +
    "Consumes AI usage.",
  permissions: { workspace: ["read"], chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "document_processing",
    consumesServices: true,
  },
  access: "write",
  params: workspaceParams({
    entityId: resourceIdSchema("entity"),
    versionId: resourceIdSchema("entityVersion"),
  }),
  query: v.object({
    fieldId: v.optional(
      v.pipe(
        resourceIdSchema("field"),
        v.description(
          "The version's file to summarize. Required where the version holds " +
            "more than one DOCX file.",
        ),
      ),
    ),
  }),
  requiresUsage: { actionType: "chat", modelTask: "short-text" },
  requestTimeoutMs: requestTimeoutFor(REQUEST_WORK_LIMIT_MS),
} satisfies WorkspaceHandlerConfig;

/** Named as notes, so that text moved into a note is still a change, and first,
 *  as a long comparison is cut at its end. The line both versions share keeps
 *  rewritten notes from being compared as one piece with a rewritten body. */
const withNotes = (text: string, notes: readonly { text: string }[]) =>
  [
    ...notes
      .filter((note) => note.text.trim() !== "")
      .map((note) => `Note: ${note.text}`),
    "Body:",
    text,
  ].join("\n");

/**
 * AI summary of what changed in an entity version's DOCX compared
 * to its predecessor. Both versions are resolved server-side from
 * the IDs after the workspace check; the client never supplies diff
 * text. Returns `summary: null` when the versions are identical, and
 * refuses where their notes differ but cannot be read.
 */
// A written summary says where it ran; identical versions ran nowhere.
type VersionSummaryResult =
  OwnedResult<{ summary: string }> | { summary: null; ranOn?: never };

/**
 * The handler, with where its completion runs supplied: the running service
 * passes `customerCompletionDeps`; a proof passes a fake computer.
 */
export const createVersionSummarize = (
  completionDeps: VersionSummaryCompletionDeps = customerCompletionDeps,
) =>
  createSafeHandler(
    config,
    async function* ({
      modelAdmission,
      request,
      safeDb,
      workspaceId,
      params,
      query,
      session,
      user,
      getOrgAISettings,
    }) {
      const budget = createRequestBudget({
        workMs: REQUEST_WORK_LIMIT_MS,
        signal: request.signal,
      });
      const { managedAIResidency, orgAIConfig, orgAIConfigStatus } =
        aiWorkSettings(await getOrgAISettings());

      const organizationId = session.activeOrganizationId;

      const sources = yield* loadEntityVersionDiffSources({
        safeDb,
        workspaceId,
        organizationId,
        entityId: params.entityId,
        versionId: params.versionId,
        fieldId: query.fieldId,
        budget,
      });

      const notes = yield* loadEntityVersionNotes(sources, budget);
      if (notes.status === "unread") {
        return yield* Result.err(
          new HandlerError({
            status: 422,
            code: VERSION_NOTES_UNREAD_ERROR_CODE,
            message: "The footnotes or endnotes differ but cannot be read",
            hint: "Compare the notes of the two versions in the documents.",
          }),
        );
      }

      const summarized = yield* Result.await(
        summarizeVersionChange({
          completion: completionDeps(safeDb),
          admission: configuredModelAdmission({ modelAdmission }),
          prevText: withNotes(sources.prevText, notes.previous),
          currentText: withNotes(sources.currentText, notes.next),
          feature: "entities.version_summary",
          orgAIConfig,
          orgAIConfigStatus,
          managedAIResidency,
          organizationId,
          safeDb,
          userId: user.id,
          workspaceId,
          budget,
        }),
      );

      return Result.ok<VersionSummaryResult>(summarized ?? { summary: null });
    },
  );

export default createVersionSummarize();
