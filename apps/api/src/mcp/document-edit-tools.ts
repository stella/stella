import { panic, Result } from "better-result";
import { and, desc, eq, inArray, notInArray } from "drizzle-orm";
import * as v from "valibot";

import {
  DOCX_REVIEW_OPERATIONS_KEY,
  DOCX_SUGGEST_CHANGES_OPTIONS_BY_SURFACE,
  DOCX_SUGGESTION_SURFACE,
  docxReviewScopeError,
} from "@stll/api-contract/chat-docx-suggestions";
import type {
  ChatLocalRunDocument,
  ChatLocalRunDocumentCallDecline,
} from "@stll/api-contract/chat-local-run-document-call";

import type { SafeDb } from "@/api/db/safe-db-types";
import { docxSuggestions } from "@/api/db/schema";
import {
  createSuggestChangesTools,
  SUGGEST_CHANGES_TOOL_NAME,
} from "@/api/handlers/chat/tools/folio-agent-tools";
import { readRunDocumentAccess } from "@/api/lib/desktop-runner/run-document-access";
import { LIMITS } from "@/api/lib/limits";
import {
  brandPersistedDocxSuggestionId,
  brandPersistedEntityId,
  brandPersistedWorkspaceId,
} from "@/api/lib/safe-id-boundaries";
import { AGENT_RUN_SURFACE } from "@/api/mcp/gateway/mode-policy";
import type { RunDocumentCalls } from "@/api/mcp/run-document-calls";

import { nullAsAbsent } from "./input-schemas";
import { defineMcpToolSet } from "./tool-types";
import type { McpToolInputSchema, TypedMcpToolHandler } from "./tool-types";
import {
  internalFailureResult,
  structuredErrorResult,
  toolDataResult,
  validationErrorResult,
} from "./tool-utils";
import {
  defineMcpToolOutput,
  defineValibotMcpTool,
} from "./valibot-tool-definition";

/**
 * How a run on the member's computer changes the Word document open beside
 * its chat: the cloud chat's own `suggest_changes`, made by the page that
 * shows the document. The page parses the operations and places them in the
 * review list exactly as it does for a cloud chat; nothing here edits.
 */

const cloudTool = createSuggestChangesTools(
  DOCX_SUGGESTION_SURFACE.fileOverlay,
  { textRanges: "withheld" },
)[SUGGEST_CHANGES_TOOL_NAME];

const { maxOperations } =
  DOCX_SUGGEST_CHANGES_OPTIONS_BY_SURFACE[DOCX_SUGGESTION_SURFACE.fileOverlay];

const argsSchema = nullAsAbsent(
  v.strictObject({
    [DOCX_REVIEW_OPERATIONS_KEY]: v.pipe(
      v.array(v.record(v.string(), v.unknown())),
      v.minLength(LIMITS.mcpNonEmptyMin),
      v.maxLength(maxOperations),
    ),
  }),
);

const outputSchema = v.strictObject({
  status: v.picklist([
    "waiting_for_review",
    "partly_waiting_for_review",
    "nothing_placed",
  ]),
  message: v.string(),
  /** What the editor returned: queued and skipped operations, with reasons. */
  editor: v.record(v.string(), v.unknown()),
});

const definition = defineValibotMcpTool({
  name: SUGGEST_CHANGES_TOOL_NAME,
  consumesServices: false,
  annotations: {
    title: "Suggest changes",
    destructiveHint: false,
    // Once the member decided on them, the same changes are suggested anew.
    idempotentHint: false,
    openWorldHint: false,
    readOnlyHint: false,
  },
  nonDestructiveReason:
    "Places suggestions beside the document; its text changes only when the member accepts one.",
  description: cloudTool.description,
  inputSchema: argsSchema,
  access: "write",
  accountAccess: "sandbox",
  agentRunSurface: AGENT_RUN_SURFACE,
  memberApproval: "required",
  permissions: { type: "all", permissions: { entity: ["update"] } },
  anonymized: { exposure: "excluded", reason: "write" },
  scope: "stella:documents_write",
});

const refused = (message: string, hint: string) =>
  structuredErrorResult({ code: "conflict", message, hint });

const GIVE_WORDING =
  "Tell the user so, and give the exact wording of the change in your answer.";

const unclaimedResult = (reason: ChatLocalRunDocumentCallDecline | null) => {
  switch (reason) {
    case null:
    case "other_document":
      return refused(
        "The document is not open in stella, so nothing was suggested.",
        "Ask the user to open the document beside this chat, then call the tool again.",
      );
    case "other_version":
      return refused(
        "stella shows another version of the document than this run was given, so nothing was suggested.",
        "Ask the user to send a new message with the version they mean open.",
      );
    case "view_only":
      return refused(
        "The document is open for reading only, so nothing was suggested.",
        GIVE_WORDING,
      );
    default:
      reason satisfies never;
      return panic("Unhandled decline reason");
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** How many operations the editor placed in the review list. */
const queuedCount = (result: Record<string, unknown>): number => {
  const inner = result["result"];
  const placed = isRecord(inner) ? inner : result;
  const queued = placed["queued"];
  return result["ok"] === true && Array.isArray(queued) ? queued.length : 0;
};

/** How far the clocks of the API and the database may differ. */
const CLOCK_MARGIN_MS = 5000;

type MayBeStoredOptions = {
  calls: Pick<RunDocumentCalls, "readPlaced">;
  claimedAt: Date;
  document: ChatLocalRunDocument;
  safeDb: SafeDb;
};

/**
 * Whether the page that took a call at `claimedAt` may have stored suggestions
 * it did not report: the chat has some for the document from then on that no
 * answered call names.
 */
const mayBeStored = async ({
  calls,
  claimedAt,
  document,
  safeDb,
}: MayBeStoredOptions) => {
  const placed = await calls.readPlaced();
  if (Result.isError(placed)) {
    return Result.err(placed.error);
  }
  const { suggestionIds, threadId } = placed.value;
  if (threadId === null) {
    return Result.ok(true);
  }
  return await safeDb(async (tx) => {
    const newestUnreported = await tx
      .select({ createdAt: docxSuggestions.createdAt })
      .from(docxSuggestions)
      .where(
        and(
          eq(
            docxSuggestions.workspaceId,
            brandPersistedWorkspaceId(document.workspaceId),
          ),
          eq(
            docxSuggestions.entityId,
            brandPersistedEntityId(document.entityId),
          ),
          eq(docxSuggestions.originThreadId, threadId),
          notInArray(
            docxSuggestions.id,
            suggestionIds.map(brandPersistedDocxSuggestionId),
          ),
        ),
      )
      .orderBy(desc(docxSuggestions.createdAt))
      .limit(1);
    const createdAt = newestUnreported.at(0)?.createdAt;
    return (
      createdAt !== undefined &&
      createdAt.getTime() >= claimedAt.getTime() - CLOCK_MARGIN_MS
    );
  });
};

const unconfirmedResult = () =>
  refused(
    "stella took the change but has not confirmed it. It may already be in the review list.",
    "Ask the user to look at the suggestions beside the document. Only when the user says that the change is not there, call the tool again after a few minutes: stella makes it again only if nothing of it was saved.",
  );

const handleSuggestChanges: TypedMcpToolHandler<
  v.InferOutput<typeof outputSchema>
> = async ({ args, context }) => {
  const parsed = v.safeParse(argsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  const { accessibleWorkspaceStatusById, request, runCall, safeDb } = context;
  const calls = context.runDocumentCalls;
  if (calls === undefined || runCall === undefined) {
    return panic("suggest_changes was called outside a run of the member");
  }
  const scopeError = docxReviewScopeError(runCall.args);
  if (scopeError !== null) {
    return refused(scopeError.error, "Send only the operations array.");
  }
  const bound = await calls.readDocument();
  if (Result.isError(bound)) {
    return internalFailureResult(bound.error, "mcp.suggest_changes.read_error");
  }
  const document = bound.value;
  if (document === null) {
    return structuredErrorResult({
      code: "not_found",
      message:
        "This run has no document to change: none was open for editing when its message was sent, or the run was told to stop.",
      hint: GIVE_WORDING,
    });
  }
  const access = await readRunDocumentAccess({
    document,
    matterStatus: (workspaceId) =>
      accessibleWorkspaceStatusById.get(workspaceId),
    safeDb,
  });
  if (Result.isError(access)) {
    return internalFailureResult(
      access.error,
      "mcp.suggest_changes.access_error",
    );
  }
  if (access.value === "unavailable") {
    return refused(
      "The document can no longer be changed: its matter is closed, or the user cannot reach it any more.",
      GIVE_WORDING,
    );
  }
  if (access.value === "other_version") {
    return unclaimedResult("other_version");
  }

  const mayBeStoredSince = async (claimedAt: Date) =>
    await mayBeStored({ calls, claimedAt, document, safeDb });
  const outcome = await calls.request({
    toolName: SUGGEST_CHANGES_TOOL_NAME,
    // What the member was shown is what the editor gets.
    args: runCall.args,
    signal: request?.signal ?? new AbortController().signal,
    mayBeStored: mayBeStoredSince,
    allDecided: async ({ claimedAt, result, suggestionIds }) => {
      if (queuedCount(result) === 0) {
        return Result.ok(true);
      }
      if (suggestionIds.length === 0) {
        const stored = await mayBeStoredSince(claimedAt);
        return Result.isError(stored) ? stored : Result.ok(!stored.value);
      }
      return await safeDb(async (tx) => {
        const pending = await tx
          .select({ id: docxSuggestions.id })
          .from(docxSuggestions)
          .where(
            and(
              eq(
                docxSuggestions.workspaceId,
                brandPersistedWorkspaceId(document.workspaceId),
              ),
              inArray(
                docxSuggestions.id,
                suggestionIds.map(brandPersistedDocxSuggestionId),
              ),
              eq(docxSuggestions.status, "pending"),
            ),
          )
          .limit(1);
        return pending.length === 0;
      });
    },
  });
  if (Result.isError(outcome)) {
    return internalFailureResult(
      outcome.error,
      "mcp.suggest_changes.request_error",
    );
  }
  switch (outcome.value.type) {
    case "answered": {
      const { claimedAt, result, suggestionIds } = outcome.value;
      const queued = queuedCount(result);
      const saved = suggestionIds.length;
      if (queued === 0) {
        return toolDataResult({
          status: "nothing_placed",
          message:
            "The editor placed no suggestion. The document is unchanged; the reasons are in `editor`.",
          editor: result,
        });
      }
      if (saved === 0) {
        const stored = await mayBeStoredSince(claimedAt);
        if (Result.isError(stored)) {
          return internalFailureResult(
            stored.error,
            "mcp.suggest_changes.saved_error",
          );
        }
        return stored.value
          ? unconfirmedResult()
          : refused(
              "stella could not save the suggestions, so none of them waits for review. Either too many already wait for this document, or saving failed.",
              "Tell the user so. When the user has decided on suggestions that wait beside the document, or asks to try again, call the tool again.",
            );
      }
      if (saved < queued) {
        return toolDataResult({
          status: "partly_waiting_for_review",
          message: `Only ${String(saved)} of ${String(queued)} suggestions were saved and wait for the user's review. Ask the user to check which are there. The document changes only where the user accepts one: never say that it was changed.`,
          editor: result,
        });
      }
      return toolDataResult({
        status: "waiting_for_review",
        message: `${String(saved)} suggestions wait for the user's review. The document changes only where the user accepts one: never say that it was changed.`,
        editor: result,
      });
    }
    case "closed":
      return unclaimedResult(outcome.value.declineReason);
    case "unconfirmed":
      return unconfirmedResult();
    case "limit_reached":
      return refused(
        "This run has made as many calls to change the document as one run may.",
        "Continue in the user's next message.",
      );
    case "run_unavailable":
      return structuredErrorResult({
        code: "not_found",
        message: "This run was told to stop, so nothing was suggested.",
        hint: "Do not call it again.",
      });
    default:
      outcome.value satisfies never;
      return panic("Unhandled document call outcome");
  }
};

export const DOCUMENT_EDIT_TOOL_HANDLERS = {
  [SUGGEST_CHANGES_TOOL_NAME]: handleSuggestChanges,
};

// The operations' own schema, as the cloud chat's model reads it.
const inputSchema: McpToolInputSchema = {
  ...cloudTool.inputSchema,
  type: "object",
};

export const DOCUMENT_EDIT_TOOL_SET = defineMcpToolSet(
  [{ ...definition, inputSchema }] as const,
  DOCUMENT_EDIT_TOOL_HANDLERS,
  { [SUGGEST_CHANGES_TOOL_NAME]: defineMcpToolOutput(outputSchema) },
);
