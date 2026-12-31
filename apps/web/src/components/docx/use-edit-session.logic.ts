/**
 * The browser DOCX edit session's state model and the decisions taken on a
 * failed session call. `use-edit-session.ts` owns the requests; this module
 * owns what a response means, so the mapping is testable without a session.
 */

import { panic, Result } from "better-result";

import type { PageMember } from "@stll/api-contract/page-member";
import {
  mayHaveReachedServer,
  STORAGE_FULL_CODE,
} from "@stll/api-contract/request-delivery";

import { isSameMember } from "@/lib/account/page-member";
import {
  type APIError,
  HTTP_TOO_MANY_REQUESTS,
  retryAfterMsFrom,
} from "@/lib/errors/api";

import type { DocxDraft, DraftSuggestion } from "./docx-draft-suggestions";
import type { UnsavedPart } from "./editor-snapshot";
import type { HeldUnsavedCopy } from "./unsaved-copy-keeper";

type DocumentMembership = {
  owner: PageMember;
  active: PageMember;
  known: PageMember;
  page: PageMember | null;
  ending: boolean;
  held: boolean;
};

export const documentSaveAccess = ({
  owner,
  active,
  known,
  page,
  ending,
  held,
}: DocumentMembership) => {
  if (
    ending ||
    owner.userId !== active.userId ||
    known.userId !== owner.userId ||
    (page && page.userId !== owner.userId)
  ) {
    return "ended";
  }
  return !held &&
    active.organizationId === owner.organizationId &&
    isSameMember(owner, known) &&
    (!page || isSameMember(owner, page))
    ? "allowed"
    : "held";
};

/** A session refresh can belong to a different person or organization. */
export const notifyReturningOwner = (
  membership: DocumentMembership,
  listener: (() => void) | null,
) => {
  if (documentSaveAccess(membership) === "allowed") {
    listener?.();
  }
};

/** One save: the document, and the AI suggestions its bytes contain. */
export type Upload = {
  sessionId: string;
  file: File;
  suggestions: readonly DraftSuggestion[];
  /** The kept text these bytes contain. A resend names the same state of it. */
  held: HeldUnsavedCopy | null;
};

const isSameHeldCopy = (one: Upload["held"], other: Upload["held"]) =>
  one === null || other === null
    ? one === other
    : one.id === other.id && one.revision === other.revision;

/**
 * Whether storing `stored` stored `next` as well. Any doubt answers no: one
 * upload too many is harmless, one too few loses text.
 */
export const isSameUpload = async (
  stored: Upload,
  next: Upload,
): Promise<boolean> => {
  if (
    stored.sessionId !== next.sessionId ||
    stored.file.name !== next.file.name ||
    stored.file.size !== next.file.size ||
    !isSameHeldCopy(stored.held, next.held) ||
    JSON.stringify(stored.suggestions) !== JSON.stringify(next.suggestions)
  ) {
    return false;
  }
  const read = await Result.tryPromise(
    async () =>
      await Promise.all([stored.file.arrayBuffer(), next.file.arrayBuffer()]),
  );
  if (Result.isError(read)) {
    return false;
  }
  const [before, after] = read.value.map((buffer) => new Uint8Array(buffer));
  return (
    before !== undefined &&
    after !== undefined &&
    before.length === after.length &&
    before.every((byte, index) => byte === after[index])
  );
};

/** Only the final locked snapshot may ask to discard the local copy. */
type RecoverLocalDraft = { type: "recover"; recover: () => Promise<boolean> };

export type CheckpointOutcome =
  | { type: "saved" }
  | RecoverLocalDraft
  | { type: "noSession" }
  | { type: "refused"; error: APIError }
  | { type: "unreachable"; error: unknown }
  /** Not stored, and nothing is wrong with it: the server wants a pause. */
  | { type: "busy"; error: APIError; retryAfterMs: number | null };

export const resolveCheckpointFailure = (
  error: APIError,
  headers: Headers | undefined,
) => {
  // The client resolves a failed transport with status zero, and a server that
  // broke off may have stored the checkpoint. Only an answer of the server can
  // refuse it or establish that the lease was lost.
  if (mayHaveReachedServer(error.status)) {
    return { type: "unreachable", error } as const;
  }
  if (error.status === HTTP_TOO_MANY_REQUESTS) {
    return {
      type: "busy",
      error,
      retryAfterMs: (headers && retryAfterMsFrom(headers)) ?? null,
    } as const;
  }
  if (
    error.status === 409 ||
    error.status === 404 ||
    error.code === "desktop_edit_session_token_expired"
  ) {
    return { type: "recover" } as const;
  }
  return { type: "refused", error } as const;
};

/** Whether the save was refused only because the plan has no room for it. */
export const isStorageFull = (
  outcome: CheckpointOutcome | null,
): outcome is Extract<CheckpointOutcome, { type: "refused" }> =>
  outcome?.type === "refused" && outcome.error.code === STORAGE_FULL_CODE;

/**
 * The one notice about a document that could not be finished: a further
 * failure takes its place, and the finish that succeeds closes it.
 */
export const finishNoticeId = (fieldId: string) => `docx-finish:${fieldId}`;

/** What leaving the editor does once its final checkpoint has settled. */
export type CheckpointLeaveAction =
  | { type: "finalize" }
  | { type: "close" }
  | { type: "stay" }
  | RecoverLocalDraft
  | { type: "report"; error: unknown };

/**
 * `close` leaves without a word, and only when no session means nothing was
 * lost: the user typed nothing here, and nothing is unsaved. A session can
 * also vanish because a concurrent checkpoint was taken over while this one
 * serialized; the user's edits then live only on screen, so the document
 * `stay`s behind the released banner, which already explains itself. Only a
 * checkpoint with a cause is reported.
 */
export const checkpointLeaveAction = (
  {
    checkpoint: outcome,
    unsaved,
  }: { checkpoint: CheckpointOutcome; unsaved: UnsavedPart },
  { userEdited }: { userEdited: boolean },
): CheckpointLeaveAction => {
  switch (outcome.type) {
    case "saved":
      return { type: "finalize" };
    case "noSession":
      return userEdited || unsaved !== "nothing"
        ? { type: "stay" }
        : { type: "close" };
    case "recover":
      return outcome;
    case "refused":
    case "unreachable":
    case "busy":
      return { type: "report", error: outcome.error };
    default:
      outcome satisfies never;
      return panic("Unhandled checkpoint outcome");
  }
};

export type EditSessionState =
  | { status: "idle" }
  | { status: "opening" }
  | {
      status: "editing";
      draft: DocxDraft;
      sessionToken: string;
      buffer: ArrayBuffer;
      fileName: string;
    }
  | { status: "saving" }
  | {
      /**
       * Another tab, window or device opened the same document, so the server
       * moved the lock there and released this session. Not an error: the
       * document stays on screen read-only, including whatever this tab has
       * not saved, and reopening takes the session back.
       */
      status: "released";
      reason: "takenOver";
      hasUnsavedChanges: boolean;
    }
  /**
   * The session ran out or was finished elsewhere, and the server has all of
   * the person's text. Reopening starts from its copy.
   */
  | { status: "released"; reason: "ended" }
  | {
      status: "error";
      reason: EditSessionErrorReason;
      source: EditSessionErrorSource;
      detail?: string | undefined;
    };

export const activeDraft = (state: EditSessionState) =>
  state.status === "editing" ? state.draft : null;

export type EditSessionErrorReason =
  | "authRequired"
  | "permissionDenied"
  | "downloadFailed"
  | "olderVersion"
  | "unknown";

type EditSessionErrorSource = "open" | "download" | "finalize";

const SESSION_TAKEN_OVER_STATUS = 409;

type ResolveTakenOverSessionOptions = {
  hasUnsavedChanges: boolean;
  status: number;
};

/**
 * A 409 on any session call means the lock moved elsewhere. Returns null for
 * every other status so the caller decides what that failure is.
 */
export const resolveTakenOverSession = ({
  hasUnsavedChanges,
  status,
}: ResolveTakenOverSessionOptions): EditSessionState | null =>
  status === SESSION_TAKEN_OVER_STATUS
    ? { status: "released", reason: "takenOver", hasUnsavedChanges }
    : null;

const getEditSessionErrorReason = (status: number): EditSessionErrorReason => {
  if (status === 401) {
    return "authRequired";
  }

  if (status === 403) {
    return "permissionDenied";
  }

  return "unknown";
};

type ResolveEditSessionFailureOptions = ResolveTakenOverSessionOptions & {
  detail: string | undefined;
  source: EditSessionErrorSource;
};

/** A failed open or finalize: the take-over is recoverable, the rest is not. */
export const resolveEditSessionFailure = ({
  detail,
  hasUnsavedChanges,
  source,
  status,
}: ResolveEditSessionFailureOptions): EditSessionState =>
  resolveTakenOverSession({ hasUnsavedChanges, status }) ?? {
    status: "error",
    reason: getEditSessionErrorReason(status),
    source,
    detail,
  };
