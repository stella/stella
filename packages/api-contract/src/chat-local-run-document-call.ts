import * as v from "valibot";

/**
 * A run on the member's computer changes the document open beside its chat
 * through the page that shows it. stella records the run's call and tells the
 * chat's stream that one is waiting; a page of the member with that document
 * open claims it, places the change in the review list and answers with what
 * the editor returned. The stream names the call and never its content.
 */

/** Custom stream event: a run's call waits for a page with the document open. */
export const CHAT_LOCAL_RUN_DOCUMENT_CALL_EVENT =
  "stella.local-run.document-call";

export const CHAT_LOCAL_RUN_DOCUMENT_CALL_STATES = [
  "open",
  "claimed",
  "answered",
  "closed",
] as const;
export type ChatLocalRunDocumentCallState =
  (typeof CHAT_LOCAL_RUN_DOCUMENT_CALL_STATES)[number];

/** Why a page of the chat could not take a call. */
export const CHAT_LOCAL_RUN_DOCUMENT_CALL_DECLINES = [
  "other_document",
  "other_version",
  "view_only",
] as const;
export type ChatLocalRunDocumentCallDecline =
  (typeof CHAT_LOCAL_RUN_DOCUMENT_CALL_DECLINES)[number];

/**
 * How long a call waits for a page to claim it, and then for the page's
 * answer. Together they stay under the 60 seconds a harness gives a tool.
 */
export const CHAT_LOCAL_RUN_DOCUMENT_CALL_CLAIM_MS = 15_000;
export const CHAT_LOCAL_RUN_DOCUMENT_CALL_ANSWER_MS = 20_000;

/**
 * How long after it first asked for a call a page may still place the change.
 * A page held back for longer places nothing and says so.
 */
export const CHAT_LOCAL_RUN_DOCUMENT_CALL_PLACE_MS = 10_000;
/**
 * How long after its claim a call without an answer counts as left behind: a
 * page has placed the change and ended every retry of storing it by then
 * (three requests of 30 seconds each and the pauses between them).
 */
export const CHAT_LOCAL_RUN_DOCUMENT_CALL_LEFT_BEHIND_MS = 150_000;

/** The document a run may change: the version open when its turn was sent. */
export const chatLocalRunDocumentSchema = v.strictObject({
  workspaceId: v.pipe(v.string(), v.uuid()),
  entityId: v.pipe(v.string(), v.uuid()),
  fileFieldId: v.pipe(v.string(), v.uuid()),
});
export type ChatLocalRunDocument = v.InferOutput<
  typeof chatLocalRunDocumentSchema
>;

export const chatLocalRunDocumentCallEventSchema = v.strictObject({
  callId: v.pipe(v.string(), v.uuid()),
  document: chatLocalRunDocumentSchema,
});
export type ChatLocalRunDocumentCallEvent = v.InferOutput<
  typeof chatLocalRunDocumentCallEventSchema
>;

/**
 * `POST /chat/threads/:threadId/document-calls/:callId/claim`: a page takes a
 * call, naming the document it shows, or says why it cannot.
 */
export const chatLocalRunDocumentCallClaimRequestSchema = v.variant("type", [
  v.strictObject({
    type: v.literal("claim"),
    claimId: v.pipe(v.string(), v.uuid()),
    document: chatLocalRunDocumentSchema,
  }),
  v.strictObject({
    type: v.literal("decline"),
    reason: v.picklist(CHAT_LOCAL_RUN_DOCUMENT_CALL_DECLINES),
  }),
]);
export type ChatLocalRunDocumentCallClaimRequest = v.InferOutput<
  typeof chatLocalRunDocumentCallClaimRequestSchema
>;

/** What the run asked for, for the one page that may make it. */
export type ChatLocalRunDocumentCallClaimOutcome =
  | { type: "claimed"; toolName: string; input: Record<string, unknown> }
  /** Another page has the call, its time is over, or this was a decline. */
  | { type: "not_claimed" };

/** The most text a page answers with, as JSON characters. */
export const CHAT_LOCAL_RUN_DOCUMENT_CALL_RESULT_MAX_CHARS = 200_000;
/** The most suggestions one call places, as `suggest_changes` takes. */
export const CHAT_LOCAL_RUN_DOCUMENT_CALL_MAX_SUGGESTIONS = 200;

/** `POST /chat/threads/:threadId/document-calls/:callId/answer`. */
export const chatLocalRunDocumentCallAnswerRequestSchema = v.strictObject({
  claimId: v.pipe(v.string(), v.uuid()),
  /** What the editor returned for the call. */
  result: v.pipe(
    v.record(v.string(), v.unknown()),
    v.check(
      (result) =>
        JSON.stringify(result).length <=
        CHAT_LOCAL_RUN_DOCUMENT_CALL_RESULT_MAX_CHARS,
      "The answer is too long",
    ),
  ),
  /** The stored suggestions the call placed in the review list. */
  suggestionIds: v.pipe(
    v.array(v.pipe(v.string(), v.uuid())),
    v.maxLength(CHAT_LOCAL_RUN_DOCUMENT_CALL_MAX_SUGGESTIONS),
  ),
});
export type ChatLocalRunDocumentCallAnswerRequest = v.InferOutput<
  typeof chatLocalRunDocumentCallAnswerRequestSchema
>;
