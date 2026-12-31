import { panic, type Result, type UnhandledException } from "better-result";
import * as v from "valibot";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import type { ApiRefusalCode } from "@stll/api-contract/refusal-codes";
import {
  checkpointNeverStored,
  STORAGE_FULL_CODE,
} from "@stll/api-contract/request-delivery";

import type { Fetch } from "@/connection/http";
import type { AccessTokenSource } from "@/connection/session";
import { mayHaveArrived, requestApi } from "@/state/api-request";
import type { ApiError } from "@/state/api-request";
import { partOfType } from "@/state/form-part";
import type { FormPart } from "@/state/form-part";

/**
 * Editing a document, the web's way: opening takes the document's edit lock
 * and hands back a working copy and a session token; each checkpoint stores
 * the edited file under that token, and finishing makes the last checkpoint
 * the document's new version, or gives the lock back when nothing changed.
 */

const READ_ONLY_CODE = "entity_read_only" satisfies ApiRefusalCode;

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
  // A self-hosted server older than this field leaves it out.
  newerVersionNumber: v.optional(
    v.nullable(v.pipe(v.number(), v.integer())),
    null,
  ),
});

/** An open edit session; its token changes as checkpoints rotate it. */
export type EditSession = {
  readonly sessionId: string;
  readonly sessionToken: string;
  readonly fileName: string;
  /**
   * `uncertain` until an upload is answered: its lost reply may hide a stored
   * checkpoint and a rotated token, which sending the same bytes recovers.
   */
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
  /** The document's current version when a resumed edit started before it. */
  readonly newerVersionNumber: number | null;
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

type SettledCheckpoint =
  | { readonly outcome: "stored"; readonly session: EditSession }
  | { readonly outcome: "takenOver" }
  | {
      readonly outcome: "failed" | "storageFull";
      readonly session: ReturnType<typeof beginEditCheckpoint>;
      readonly unanswered: Uint8Array | null;
    };

/**
 * Stores a save. The server may already hold the `unanswered` bytes, whose
 * token then only answers those same bytes, so they are sent again before
 * anything newer. Without `bytes` only the unanswered save is settled.
 */
export const saveEditCheckpoint = async ({
  session,
  unanswered,
  bytes,
  send,
}: {
  readonly session: EditSession;
  readonly unanswered: Uint8Array | null;
  readonly bytes: Uint8Array | null;
  readonly send: (
    session: ReturnType<typeof beginEditCheckpoint>,
    bytes: Uint8Array,
  ) => Promise<Result<EditSession, ApiError | UnhandledException>>;
}): Promise<SettledCheckpoint> => {
  let current = session;
  if (unanswered !== null) {
    const settled = await send(beginEditCheckpoint(current), unanswered);
    if (settled.isOk()) {
      current = settled.value;
    } else {
      const { error } = settled;
      if (error._tag === "ApiRequestError" && sessionTakenOver(error)) {
        return { outcome: "takenOver" };
      }
      const neverStored =
        error._tag === "ApiRequestError" &&
        checkpointNeverStored({ status: error.status, code: error.code });
      if (!neverStored || bytes === null) {
        return {
          outcome: storageFull(error) ? "storageFull" : "failed",
          session: beginEditCheckpoint(current),
          unanswered: neverStored ? null : unanswered,
        };
      }
    }
  }
  if (bytes === null) {
    return { outcome: "stored", session: current };
  }
  const pending = beginEditCheckpoint(current);
  const stored = await send(pending, bytes);
  if (stored.isOk()) {
    return { outcome: "stored", session: stored.value };
  }
  const { error } = stored;
  if (error._tag === "ApiRequestError" && sessionTakenOver(error)) {
    return { outcome: "takenOver" };
  }
  return {
    outcome: storageFull(error) ? "storageFull" : "failed",
    session: pending,
    unanswered:
      error._tag === "ApiRequestError" && mayHaveArrived(error) ? bytes : null,
  };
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
  const finish = async () =>
    await requestApi({
      fetch,
      source,
      path: sessionPath(session.sessionId, "finalize"),
      body: { sessionToken: session.sessionToken },
      schema: v.object({ outcome: v.picklist(["no_changes", "finalized"]) }),
    });
  const first = await finish();
  // The server answers a repeated finish with the version it stored.
  const finalized =
    first.isErr() && mayHaveArrived(first.error) ? await finish() : first;
  if (finalized.isOk()) {
    return finalized.value.outcome;
  }
  if (documentReadOnly(finalized.error)) {
    return "readOnly";
  }
  return storageFull(finalized.error) ? "storageFull" : "failed";
};

/** A close can have consumed the token even if every reply was lost.
 * Never reopen that token for writing. Stored work still needs a publication
 * decision, while an uncertain upload still belongs to the viewer. */
export const finishEditSession = async (
  caller: Caller & { readonly session: EditSession },
) => {
  const result = await closeEditSession({ ...caller, reason: "finish" });
  // A full storage is a definite answer: no version was made, and the edit
  // stays open under the same token. On a document that opens for reading
  // only, the server has ended the edit.
  if (
    result === "finalized" ||
    result === "no_changes" ||
    result === "readOnly" ||
    result === "storageFull"
  ) {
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

const storageFull = (error: ApiError | UnhandledException): boolean =>
  error._tag === "ApiRequestError" && error.code === STORAGE_FULL_CODE;

/** The server opens the document for reading only. */
export const documentReadOnly = (error: ApiError): boolean =>
  error._tag === "ApiRequestError" && error.code === READ_ONLY_CODE;

/** Other conflicts, e.g. an inactive matter, do not imply a takeover. */
export const sessionTakenOver = (error: ApiError): boolean =>
  error._tag === "ApiRequestError" &&
  error.status === 409 &&
  error.code === "desktop_edit_session_taken_over";
