import { panic, type Result } from "better-result";
import * as v from "valibot";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import type { Fetch } from "@/connection/http";
import type { AccessTokenSource } from "@/connection/session";
import { requestApi } from "@/state/api-request";
import type { ApiError } from "@/state/api-request";
import { partOfType } from "@/state/form-part";
import type { FormPart } from "@/state/form-part";

/**
 * Editing a document, the web's way: opening takes the document's edit lock
 * and hands back a working copy and a session token; each checkpoint stores
 * the edited file under that token, and finishing makes the last checkpoint
 * the document's new version, or gives the lock back when nothing changed.
 */

/** Which document, and which of its file columns, is edited. */
export type EditTarget = {
  readonly workspaceId: string;
  readonly entityId: string;
  readonly propertyId: string;
};

type Caller = {
  readonly fetch: Fetch;
  readonly source: AccessTokenSource;
};

const openedSchema = v.object({
  sessionId: v.pipe(v.string(), v.minLength(1)),
  sessionToken: v.pipe(v.string(), v.minLength(1)),
  downloadUrl: v.pipe(v.string(), v.url()),
  fileName: v.pipe(v.string(), v.minLength(1)),
  resumedFromCheckpoint: v.boolean(),
  baseVersionNumber: v.pipe(v.number(), v.integer()),
});

/** An open edit session; its token changes as checkpoints rotate it. */
export type EditSession = {
  readonly sessionId: string;
  readonly sessionToken: string;
  readonly fileName: string;
  /** A lost upload response may hide a committed checkpoint and a rotated token. */
  readonly draft: "clean" | "uncertain" | "stored";
};

export type OpenedEditSession = EditSession & {
  /** A short-lived link to the working copy, with any earlier checkpoint. */
  readonly downloadUrl: string;
  /**
   * The version the lock is on: the session's edits become the version after
   * it, so they must start from it.
   */
  readonly baseVersionNumber: number;
};

export const sessionPath = (
  sessionId: string,
  action: "checkpoint" | "finalize" | "events",
) => `/v1/desktop-edit-sessions/${encodeURIComponent(sessionId)}/${action}`;

/** A checkpoint carries the whole document; the server allows a minute. */
const CHECKPOINT_TIMEOUT_MS = 60_000;

export const openEditSession = async ({
  fetch,
  source,
  workspaceId,
  entityId,
  propertyId,
}: Caller & EditTarget): Promise<Result<OpenedEditSession, ApiError>> => {
  const opened = await requestApi({
    fetch,
    source,
    path: `/v1/entities/${encodeURIComponent(workspaceId)}/desktop-edit-sessions/open`,
    body: { entityId, propertyId, onExpiry: "finalize" },
    schema: openedSchema,
  });
  return opened.map(
    ({ resumedFromCheckpoint, ...openedSession }) =>
      ({
        ...openedSession,
        draft: resumedFromCheckpoint ? "stored" : "clean",
      }) satisfies OpenedEditSession,
  );
};

/** Mark the session before the first await, including writing the upload file. */
export const beginEditCheckpoint = ({
  sessionId,
  sessionToken,
  fileName,
}: EditSession) =>
  ({
    sessionId,
    sessionToken,
    fileName,
    draft: "uncertain",
  }) as const;

const checkpointSchema = v.object({
  rotatedSessionToken: v.nullish(v.pipe(v.string(), v.minLength(1))),
});

/**
 * Stores the edited file, on the phone Expo's `File`, as a Word document,
 * the type the server checks. The session
 * the next request must use comes back: the server may rotate its token.
 */
export const checkpointEditSession = async ({
  fetch,
  source,
  session,
  file,
}: Caller & {
  readonly session: ReturnType<typeof beginEditCheckpoint>;
  readonly file: FormPart;
}): Promise<Result<EditSession, ApiError>> => {
  const form = new FormData();
  form.append("file", partOfType(file, DOCX_MIME_TYPE));
  form.append("sessionToken", session.sessionToken);
  const stored = await requestApi({
    fetch,
    source,
    path: sessionPath(session.sessionId, "checkpoint"),
    body: form,
    schema: checkpointSchema,
    timeoutMs: CHECKPOINT_TIMEOUT_MS,
  });
  return stored.map(({ rotatedSessionToken }) => ({
    sessionId: session.sessionId,
    fileName: session.fileName,
    draft: "stored" as const,
    sessionToken: rotatedSessionToken ?? session.sessionToken,
  }));
};

/** Only a token can close the exact edit we opened. An interrupted
 * screen must never publish an unseen draft or race a checkpoint. */
export const closeEditSession = async ({
  fetch,
  source,
  session,
  reason,
}: Caller & {
  readonly session: EditSession;
  readonly reason: "finish" | "interrupted";
}) => {
  if (reason === "interrupted" && session.draft !== "clean") {
    return "retained";
  }
  if (session.draft === "uncertain") {
    return "failed";
  }
  const finalized = await requestApi({
    fetch,
    source,
    path: sessionPath(session.sessionId, "finalize"),
    body: { sessionToken: session.sessionToken },
    schema: v.object({ outcome: v.picklist(["no_changes", "finalized"]) }),
  });
  return finalized.isOk() ? finalized.value.outcome : "failed";
};

/** A clean close can have cancelled the token even if the reply was lost.
 * Never reopen that token for writing. Stored work still needs a publication
 * decision, while an uncertain upload still belongs to the viewer. */
export const finishEditSession = async (
  caller: Caller & { readonly session: EditSession },
) => {
  const result = await closeEditSession({ ...caller, reason: "finish" });
  if (result === "finalized" || result === "no_changes") {
    return result;
  }
  switch (caller.session.draft) {
    case "clean":
      return "closeUnconfirmed";
    case "stored":
      return "retryFinish";
    case "uncertain":
      return "retryCheckpoint";
    default:
      caller.session.draft satisfies never;
      return panic("Unknown document draft state");
  }
};

/** Other conflicts, e.g. an inactive matter, do not imply a takeover. */
export const sessionTakenOver = (error: ApiError): boolean =>
  error._tag === "ApiRequestError" &&
  error.status === 409 &&
  error.code === "desktop_edit_session_taken_over";
