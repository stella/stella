/**
 * useEditSession — manages the lifecycle of a browser DOCX editing session.
 *
 * Wraps the existing desktop-edit-session API endpoints:
 * open (acquire lock + presigned URL) → checkpoint (auto-save) → finalize.
 */

import { useRef, useState } from "react";
import { flushSync } from "react-dom";

import { hashKey, useQueryClient } from "@tanstack/react-query";
import { panic, Result, TaggedError } from "better-result";
import { useTranslations } from "use-intl";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import type { PageMember } from "@stll/api-contract/page-member";
import {
  checkpointNeverStored,
  mayHaveReachedServer,
  STORAGE_FULL_CODE,
} from "@stll/api-contract/request-delivery";
import { fetchWithTimeout } from "@stll/fetch";
import { useLatestCallback, useMountEffect } from "@stll/ui/effects";
import { stellaToast } from "@stll/ui/toast";

import { refetchDocxSuggestionsList } from "@/components/ai-suggestions/docx-suggestion-cache";
import { settleReviewSessionWrites } from "@/components/ai-suggestions/review-session-writes";
import { useUnsavedWork } from "@/hooks/use-unsaved-work";
import { useFormatter } from "@/i18n/formatting-context";
import { getTranslator } from "@/i18n/translator";
import {
  isDocumentEnding,
  isPageHeld,
  memberOfSession,
  readPageMember,
} from "@/lib/account/page-document";
import { reportActionFailure } from "@/lib/analytics/action-failure";
import { getAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { sessionOptions } from "@/lib/auth-query-options";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { isVersionConflict, toAPIError } from "@/lib/errors/api";
import type { APIError } from "@/lib/errors/api";
import { notifySessionExpired } from "@/lib/errors/session-expired";
import { userErrorMessage } from "@/lib/errors/user-safe";
import { notifyUserError } from "@/lib/errors/user-toast";
import { selectStableArrayBuffer } from "@/lib/files/array-buffer-utils";
import { filesKeys } from "@/lib/files/queries";
import { toSafeId } from "@/lib/safe-id";
import { entitiesKeys } from "@/lib/workspaces/queries/entities";
import { invalidateChangedEntities } from "@/lib/workspaces/queries/entity-refresh.logic";
import { unsavedCopiesKeys } from "@/lib/workspaces/queries/unsaved-copies";

import {
  closeDocxDraft,
  type DocxDraft,
  dropDraftCopy,
  finishDocxDraft,
  hasUnstoredOwnEdits,
  leaveDocxDraft,
  noteDraftSaved,
  noteDraftSaveFailed,
  noteDraftSavesEnded,
  noteDraftSent,
  openDocxDraft,
  refuseInDraft,
} from "./docx-draft-suggestions";
import { createDocumentRecord } from "./editor-snapshot";
import type { UnwrittenText } from "./editor-snapshot";
import type { CopiedEditor } from "./unsaved-copy-file";
import { createUnsavedCopyKeeper } from "./unsaved-copy-keeper";
import type { HeldUnsavedCopy, UnsavedCopyKeeper } from "./unsaved-copy-keeper";
import {
  documentSaveAccess,
  finishNoticeId,
  isSameUpload,
  notifyReturningOwner,
  resolveCheckpointFailure,
  resolveEditSessionFailure,
  resolveTakenOverSession,
} from "./use-edit-session.logic";
import type {
  CheckpointOutcome,
  EditSessionState,
  Upload,
} from "./use-edit-session.logic";

type FinalizeEditSessionResult =
  | {
      outcome: "finalized";
      entityId: string;
      fieldId: string;
      versionId: string;
      versionNumber: number;
    }
  | { outcome: "no_changes" };

type UseEditSessionOptions = {
  workspaceId: string;
  entityId: string;
  fieldId: string;
  propertyId: string;
  /** Already-rendered preview buffer, reused when the edit download matches it. */
  initialBuffer?: ArrayBuffer | undefined;
  /** Called after finalize succeeds (new version created). */
  onFinalized?: (result: FinalizeEditSessionResult) => void;
  /** The text is stored, and the plan has no room for a version of it. */
  onStorageFull: () => void;
};

/** Text that only the open editor has. */
class UnkeptTextError extends TaggedError("UnkeptTextError")<{
  message: string;
  cause?: unknown;
}> {}

const DIVERGED_DRAFT = "desktop_edit_session_draft_diverged";

type FinishOutcome =
  | "finished"
  | "stays"
  /** The edit is still open on the server, which makes the version itself. */
  | "left to the server"
  /** The edit ended, and not with a version: that would have been the answer. */
  | "ended";

/** What a refused finish means for text the server already has. Null for a
 *  refusal the person is told about. */
const storedEditRefusal = ({
  code,
  status,
}: APIError): Extract<FinishOutcome, "left to the server" | "ended"> | null => {
  // The edit's hold is over, or the person's own session.
  if (status === 401 || code === "desktop_edit_session_taken_over") {
    return "left to the server";
  }
  return status === 403 || status === 404 ? "ended" : null;
};
type SessionCredentials = { sessionId: string; sessionToken: string };
/** The session this editor writes to, and the draft it shows. */
type OpenSession = SessionCredentials & {
  member: PageMember;
  copies: UnsavedCopyKeeper;
  draft: DocxDraft;
  fileName: string;
};

type HeldSuggestions = Parameters<typeof openDocxDraft>[0]["held"];
type RecordedSuggestions =
  | { type: "absent" }
  | { type: "unreadable" }
  | { type: "recorded"; refusedIds: readonly string[] };

// A server from before the column `docx_suggestions.draft_held_at` names
// neither field, and one may answer while a release rolls out. Drop both
// defaults once no server of the earlier release can answer.
const heldIn = ({
  heldSuggestions = [],
}: {
  heldSuggestions?: HeldSuggestions;
}) => heldSuggestions;
const recordedIn = ({
  suggestions = { type: "recorded", refusedIds: [] },
}: {
  suggestions?: RecordedSuggestions;
}) => suggestions;

/** Saved edits go on from the version they began with, which may be old by now. */
const tellNewerVersion = (
  {
    baseVersionNumber,
    // A server of the release before this field may answer during a rollout.
    newerVersionNumber = null,
  }: { baseVersionNumber: number; newerVersionNumber?: number | null },
  format: ReturnType<typeof useFormatter>,
) => {
  if (newerVersionNumber === null) {
    return;
  }
  stellaToast.add({
    title: getTranslator()("folio.resumedOlderVersion", {
      baseVersion: format.number(baseVersionNumber),
      currentVersion: format.number(newerVersionNumber),
    }),
    type: "info",
    timeout: 10_000,
  });
};

// Always settle the exact session that was opened. A release by entity and
// property could cancel a newer session that another tab has already resumed.
const finishSession = async (
  { sessionId, sessionToken }: SessionCredentials,
  onConflict?: "discard",
) => {
  const { data, error } = await api["desktop-edit-sessions"]({
    sessionId,
  }).finalize.post(
    { sessionToken, ...(onConflict && { onConflict }) },
    { fetch: { keepalive: true } },
  );
  return error
    ? ({ error, data: null } as const)
    : ({ data, error: null } as const);
};

/** A finish names one session and is answered again, so a lost reply is asked for once more. */
const finishSessionReliably = async (
  send: () => Promise<Awaited<ReturnType<typeof finishSession>> | null>,
) => {
  const first = await Result.tryPromise(async () => await send());
  return Result.isError(first) ||
    (first.value?.error && mayHaveReachedServer(first.value.error.status))
    ? await send()
    : first.value;
};

const finishDetachedSession = async (session: SessionCredentials) => {
  const response = await finishSession(session);
  if (response.error) {
    getAnalytics().captureError(toAPIError(response.error), {
      fingerprintKey: "releaseEditSession:failure",
      scope: { type: "handler", handlerId: "releaseEditSession:failure" },
    });
  }
};

/** Ownership lasts as long as the open document, including when its session
 * query has no observers. Eviction cannot grant or revoke a write. */
const useDocumentOwner = () => {
  const t = useTranslations();
  const { id, activeOrganizationId } = useAuthenticatedUser();
  const client = useQueryClient();
  const [member] = useState<PageMember>(
    () =>
      readPageMember() ?? { userId: id, organizationId: activeOrganizationId },
  );
  const lastKnown = useRef(member);
  const readMember = () => {
    const current = client.getQueryData(sessionOptions.queryKey);
    return current ? memberOfSession(current) : lastKnown.current;
  };
  const membership = useLatestCallback((owner: PageMember) => ({
    owner,
    active: { userId: id, organizationId: activeOrganizationId },
    known: readMember(),
    page: readPageMember(),
    ending: isDocumentEnding(),
    held: isPageHeld(),
  }));
  const stillOwns = useLatestCallback(
    ({ member: owner }: Pick<OpenSession, "member">, explain?: boolean) => {
      const access = documentSaveAccess(membership(owner));
      if (access === "held" && explain === true) {
        stellaToast.add({
          type: "warning",
          title: t("folio.ownerChangedTitle"),
          description: t("folio.ownerChangedDescription"),
        });
      }
      return access === "allowed";
    },
  );
  const listener = useRef<(() => void) | null>(null);
  useMountEffect(() => {
    const sessionHash = hashKey(sessionOptions.queryKey);
    lastKnown.current = readMember();
    return client.getQueryCache().subscribe((event) => {
      if (
        event.type === "updated" &&
        event.action.type === "success" &&
        event.query.queryHash === sessionHash
      ) {
        // A successful session read can also mean nobody is signed in.
        const current = client.getQueryData(sessionOptions.queryKey);
        if (!current) {
          return;
        }
        lastKnown.current = memberOfSession(current);
        notifyReturningOwner(membership(member), listener.current);
      }
    });
  });
  const watchMember = useLatestCallback((onReturn: () => void) => {
    listener.current = onReturn;
    return () => {
      if (listener.current === onReturn) {
        listener.current = null;
      }
    };
  });
  return { member, stillOwns, watchMember };
};

export const useEditSession = ({
  workspaceId,
  entityId,
  fieldId,
  propertyId,
  initialBuffer,
  onFinalized,
  onStorageFull,
}: UseEditSessionOptions) => {
  const queryClient = useQueryClient();
  const format = useFormatter();
  const [state, setState] = useState<EditSessionState>({ status: "idle" });
  const [isDirty, setIsDirty] = useState(false);
  const sessionRef = useRef<OpenSession | null>(null);
  const hasDraft = useRef(false);
  /** The draft whose version the server makes, because it took no finish. */
  const leftToServer = useRef<DocxDraft | null>(null);
  const finished = useRef<{ from: string; to: string } | null>(null);
  const latestDraft = useRef<ArrayBuffer | null>(null);
  const localOnly = useRef<File | null>(null);
  // An upload the server may have stored without its reply reaching us. Its
  // token then only answers the same bytes, so they are sent again first.
  const unanswered = useRef<Upload | null>(null);
  const [conflict, setConflict] = useState<{
    file: File;
    diverged: boolean;
    resolve: (discard: boolean) => void;
  } | null>(null);
  /** The copy the open session keeps: its editor shows that text already. */
  const [copyInHand, setCopyInHand] = useState<HeldUnsavedCopy["id"] | null>(
    null,
  );
  const [confirmedCopy, setConfirmedCopy] = useState<{
    revision: number;
    retryable: boolean;
    asked: boolean;
    leave: () => boolean;
  } | null>(null);
  const pendingDecision = useRef<((discard: boolean) => void) | null>(null);
  const pendingWrites = useRef(0);
  const finishing = useRef(false);
  const checkpointQueueRef = useRef<Promise<void> | null>(null);
  checkpointQueueRef.current ??= Promise.resolve();
  const isMountedRef = useRef(true);
  const isMounted = () => isMountedRef.current;

  const [record] = useState(() => createDocumentRecord(setIsDirty));

  useUnsavedWork({
    surface: "docx-edit-session",
    guard: "unload",
    isDirty,
    ...(state.status === "editing" && { isDirtyNow: record.holdsUnsavedWork }),
  });

  const readSuggestionsAgain = () =>
    detached(
      refetchDocxSuggestionsList({ queryClient, workspaceId, entityId }),
      "use-edit-session.refetch-suggestions",
    );

  const { member, stillOwns, watchMember } = useDocumentOwner();

  const open = async (force?: boolean) => {
    if (localOnly.current || !stillOwns({ member }, true)) {
      return false;
    }
    setState({ status: "opening" });
    const entitiesApi = api.entities({
      workspaceId: toSafeId<"workspace">(workspaceId),
    });

    const response = await entitiesApi["desktop-edit-sessions"].open.post({
      entityId: toSafeId<"entity">(entityId),
      propertyId: toSafeId<"property">(propertyId),
      shownFieldId: toSafeId<"field">(fieldId),
      onExpiry: "finalize",
      ...(force && { force }),
    });

    if (response.error) {
      if (!isMounted()) {
        return false;
      }
      if (isVersionConflict(toAPIError(response.error))) {
        setState({ status: "error", reason: "olderVersion", source: "open" });
        await invalidateChangedEntities({
          queryClient,
          workspaceId,
          entityIds: [entityId],
        });
        return false;
      }
      setState(
        resolveEditSessionFailure({
          detail: userErrorMessage(response.error, "Failed to open DOCX."),
          hasUnsavedChanges: isDirty,
          source: "open",
          status: response.error.status,
        }),
      );
      return false;
    }

    const {
      sessionId,
      sessionToken,
      downloadUrl,
      fileName,
      resumedFromCheckpoint,
    } = response.data;
    const held = heldIn(response.data);
    hasDraft.current = resumedFromCheckpoint;
    finished.current = null;
    unanswered.current = null;
    finishing.current = false;
    const releaseEmptySession = async () => {
      if (!resumedFromCheckpoint && stillOwns({ member })) {
        await finishDetachedSession({ sessionId, sessionToken });
      }
    };
    if (!isMounted()) {
      await releaseEmptySession();
      return false;
    }

    const download = await Result.tryPromise(async () => {
      const fileResponse = await fetchWithTimeout(downloadUrl, {
        timeoutMs: 30_000,
      });
      return fileResponse.ok && isMounted()
        ? await fileResponse.arrayBuffer()
        : null;
    });
    if (Result.isError(download)) {
      getAnalytics().captureError(download.error, {
        fingerprintKey: "useEditSession.open:failure",
        scope: { type: "handler", handlerId: "useEditSession.open:failure" },
      });
    }
    if (Result.isError(download) || !download.value || !isMounted()) {
      await releaseEmptySession();
      if (!isMounted()) {
        return false;
      }
      setState({
        status: "error",
        reason: "downloadFailed",
        source: "download",
      });
      return false;
    }

    const downloadedBuffer = download.value;

    // Checkpoint and pagehide both consume this ref. Neither may act on
    // preview bytes while the authoritative draft is still downloading.
    const { draft, hasReleasedRows } = openDocxDraft({
      sessionId,
      entityId,
      held,
    });
    const copies = createUnsavedCopyKeeper({
      mayWrite: () => {
        const current = sessionRef.current;
        return (
          isMounted() &&
          current !== null &&
          current.draft === draft &&
          stillOwns(current)
        );
      },
      sessionId,
      workspaceId,
      entityId,
      propertyId,
      fileName,
    });
    sessionRef.current = {
      member,
      copies,
      draft,
      fileName,
      sessionId,
      sessionToken,
    };
    setConfirmedCopy(null);
    setCopyInHand(copies.id);
    latestDraft.current = resumedFromCheckpoint ? downloadedBuffer : null;
    if (hasReleasedRows) {
      readSuggestionsAgain();
    }
    record.begin();
    tellNewerVersion(response.data, format);
    setState({
      status: "editing",
      draft,
      sessionToken,
      buffer: selectStableArrayBuffer({
        incomingBuffer: downloadedBuffer,
        stableBuffer: initialBuffer,
      }),
      fileName,
    });
    await invalidateChangedEntities({
      queryClient,
      workspaceId,
      entityIds: [entityId],
    });
    return true;
  };

  const confirmDraftDiscard = async (file: File, diverged = false) => {
    if (!isMounted() || pendingDecision.current) {
      return false;
    }
    const { promise, resolve } = Promise.withResolvers<boolean>();
    pendingDecision.current = resolve;
    setConflict({ file, resolve, diverged });
    const discard = await promise;
    pendingDecision.current = null;
    setConflict(null);
    return discard;
  };

  const endDraft = (
    session: OpenSession | null,
    outcome: FinalizeEditSessionResult["outcome"],
  ) => {
    if (session && closeDocxDraft(session.draft, outcome)) {
      readSuggestionsAgain();
    }
  };

  const showKeptCopies = () => {
    setConfirmedCopy(null);
    setCopyInHand(null);
    detached(
      queryClient.invalidateQueries({
        queryKey: unsavedCopiesKeys.all({ workspaceId, entityId }),
      }),
      "use-edit-session.show-kept-copies",
    );
  };

  /** Leaves without the server: it has the text elsewhere, or nobody wants it. */
  const giveUpSession = () => {
    localOnly.current = null;
    unanswered.current = null;
    endDraft(sessionRef.current, "no_changes");
    sessionRef.current = null;
    // Shown before the way out goes on: a change of the session reads whether
    // anything here is still unsaved, and would ask about text that is kept.
    flushSync(() => {
      record.end();
      setState({ status: "idle" });
      showKeptCopies();
    });
    onFinalized?.({ outcome: "no_changes" });
  };

  const keepUnwritten = async (
    editor: CopiedEditor | null,
    buffer?: ArrayBuffer,
  ): Promise<UnwrittenText> => {
    const session = sessionRef.current;
    if (editor === null || session === null || !stillOwns(session)) {
      return {
        type: "onScreen",
        error: new UnkeptTextError({ message: "No open session to keep" }),
      };
    }
    const revision = record.revision();
    const shown = () => editor.getEditorRef()?.getState()?.doc;
    const original = shown();
    const kept = await session.copies.keep(editor, buffer);
    switch (kept.type) {
      case "kept": {
        const retryable = localOnly.current === null;
        // The editor can change before onChange. The choice only applies
        // to the document and session that supplied this confirmed copy.
        const leave = () => {
          if (
            !isMounted() ||
            sessionRef.current?.draft !== session.draft ||
            !stillOwns(session) ||
            record.revision() !== revision ||
            !original ||
            shown() !== original ||
            session.copies.held()?.revision !== kept.revision
          ) {
            return false;
          }
          giveUpSession();
          return true;
        };
        const ask = () =>
          setConfirmedCopy((current) =>
            current?.leave === leave ? { ...current, asked: true } : current,
          );
        setConfirmedCopy({
          revision: kept.revision,
          retryable,
          leave,
          asked: false,
        });
        detached(
          Promise.all([
            queryClient.invalidateQueries({
              queryKey: entitiesKeys.detail(workspaceId, entityId),
              exact: true,
            }),
            queryClient.invalidateQueries({
              queryKey: unsavedCopiesKeys.all({ workspaceId, entityId }),
            }),
          ]),
          "use-edit-session.kept-copy",
        );
        const end = hasDraft.current || unanswered.current ? { ask } : null;
        return { type: "kept", end: retryable ? end : giveUpSession };
      }
      case "refused": {
        if (kept.error.status === 401) {
          notifySessionExpired(kept.error);
          return { type: "onScreen", error: kept.error };
        }
        const { download } = kept.copy;
        if (kept.copy.format === "editor-state") {
          reportActionFailure("docx-editor");
        }
        if (!download) {
          return {
            type: "onScreen",
            error: new UnkeptTextError({
              message: "No text could be downloaded",
            }),
          };
        }
        const stillOpen = () =>
          isMounted() && sessionRef.current?.draft === session.draft;
        return {
          type: "recover",
          recover: async () => {
            if (
              !stillOpen() ||
              !(await confirmDraftDiscard(download)) ||
              // A text download cannot prove every edit was recovered.
              kept.copy.format === "editor-state" ||
              !stillOpen()
            ) {
              return false;
            }
            giveUpSession();
            return true;
          },
        };
      }
      case "unreachable":
      case "unreadable":
        return {
          type: "onScreen",
          error: new UnkeptTextError({
            message: "The text was not kept",
            cause: kept.error,
          }),
        };
      default:
        kept satisfies never;
        return panic("Unhandled keep outcome");
    }
  };

  const keepLocalDraft = (file: File): CheckpointOutcome => {
    // Continue serializing the live editor. An edit made during the refused
    // request may be newer than these bytes, so prompt only on locked leave.
    localOnly.current = file;
    if (sessionRef.current) {
      noteDraftSavesEnded(sessionRef.current.draft);
    }
    record.markUnsaved();
    return {
      type: "recover",
      recover: async () => {
        if (
          localOnly.current !== file ||
          !(await confirmDraftDiscard(file)) ||
          localOnly.current !== file
        ) {
          return false;
        }
        giveUpSession();
        return true;
      },
    };
  };

  const refuseSuggestions = (
    draft: DocxDraft,
    refusedIds: ReadonlySet<string>,
  ) => {
    if (refusedIds.size === 0) {
      return;
    }
    // Someone else decided these meanwhile. The text is saved; only the
    // record of the acceptance is not.
    refuseInDraft(refusedIds, draft);
    stellaToast.add({
      title: getTranslator()("docxReview.staleResolution"),
      type: "warning",
    });
    readSuggestionsAgain();
  };

  const sendCheckpoint = async (upload: Upload, session: OpenSession) => {
    if (!stillOwns(session)) {
      return {
        type: "unreachable",
        error: new UnkeptTextError({
          message: "Waiting for the original session",
        }),
      } as const;
    }
    const { draft } = session;
    noteDraftSent(draft, upload.suggestions);
    // A request that never gets an answer still has a cause to report.
    const sent = await Result.tryPromise(async () => {
      const answered = await api["desktop-edit-sessions"]({
        sessionId: session.sessionId,
      }).checkpoint.post({
        file: upload.file,
        sessionToken: session.sessionToken,
        suggestions: JSON.stringify(upload.suggestions),
        ...(upload.held !== null && {
          unsavedCopyId: upload.held.id,
          unsavedCopyRevision: upload.held.revision,
        }),
      });
      return answered.error
        ? ({
            error: answered.error,
            headers: answered.headers,
            data: null,
          } as const)
        : ({ error: null, data: answered.data } as const);
    });
    if (Result.isError(sent)) {
      unanswered.current = upload;
      return { type: "unreachable", error: sent.error } as const;
    }
    const response = sent.value;
    if (response.error) {
      const { status } = response.error;
      const error = toAPIError(response.error);
      const resent = unanswered.current === upload;
      unanswered.current = (
        resent ? !checkpointNeverStored(error) : mayHaveReachedServer(status)
      )
        ? upload
        : null;
      if (unanswered.current === null) {
        dropDraftCopy(draft, upload.suggestions);
      }
      const failure = resolveCheckpointFailure(error, response.headers);
      if (failure.type === "refused" && status === 401) {
        notifySessionExpired(error);
      }
      return failure;
    }

    unanswered.current = null;
    // A replay can write the previous checkpoint before the newest one fails.
    hasDraft.current = true;
    const sessionToken = response.data.rotatedSessionToken;
    setState((current) =>
      current.status === "editing" && current.draft === draft
        ? { ...current, sessionToken }
        : current,
    );
    sessionRef.current = { ...session, sessionToken };
    const recorded = recordedIn(response.data);
    const refused = new Set<string>(
      recorded.type === "recorded"
        ? recorded.refusedIds
        : upload.suggestions.map(({ id }) => id),
    );
    noteDraftSaved(draft, upload.suggestions, refused);
    refuseSuggestions(draft, refused);
    return { type: "stored" } as const;
  };

  const saveCheckpointNow = async (
    docxBuffer: ArrayBuffer,
    { suggestions, held }: Pick<Upload, "suggestions" | "held">,
  ): Promise<CheckpointOutcome> => {
    const session = sessionRef.current;
    if (!session) {
      return { type: "noSession" };
    }

    const file = new File([docxBuffer], session.fileName, {
      type: DOCX_MIME_TYPE,
    });

    if (localOnly.current) {
      return keepLocalDraft(file);
    }
    const noteSaved = () => {
      setConfirmedCopy(null);
      latestDraft.current = docxBuffer;
      return { type: "saved" } as const;
    };
    const { sessionId } = session;
    const upload = { sessionId, file, suggestions, held };
    const earlier = unanswered.current;
    if (earlier) {
      const settled = await sendCheckpoint(earlier, session);
      if (settled.type === "recover") {
        return keepLocalDraft(file);
      }
      if (settled.type !== "stored" && unanswered.current === earlier) {
        return settled;
      }
      // A retry without another edit has just stored this very document.
      if (settled.type === "stored" && (await isSameUpload(earlier, upload))) {
        return noteSaved();
      }
    }
    const current = sessionRef.current ?? session;
    const first = await sendCheckpoint(upload, current);
    // Asked again at once: the lease ends while an answer is outstanding,
    // because only the token it carries can renew it.
    const outcome =
      first.type === "unreachable"
        ? await sendCheckpoint(upload, current)
        : first;
    if (outcome.type === "recover") {
      return keepLocalDraft(file);
    }
    if (outcome.type !== "stored") {
      return outcome;
    }
    return noteSaved();
  };

  const saveCheckpoint = async (
    docxBuffer: ArrayBuffer,
    suggestions: Upload["suggestions"],
  ) => {
    const queue = checkpointQueueRef.current ?? Promise.resolve();
    const draft = sessionRef.current?.draft;
    // Read as the bytes arrive: a copy kept from now on is newer than they are.
    const held = sessionRef.current?.copies.held() ?? null;
    pendingWrites.current++;
    const checkpoint = queue.then(
      async () => await saveCheckpointNow(docxBuffer, { suggestions, held }),
    );
    checkpointQueueRef.current = Promise.allSettled([checkpoint]).then(
      ([settled]) => {
        pendingWrites.current--;
        if (
          draft !== undefined &&
          (settled.status === "rejected" || settled.value.type !== "saved")
        ) {
          noteDraftSaveFailed(draft);
        }
        return undefined;
      },
    );
    return await checkpoint;
  };

  useMountEffect(() => {
    isMountedRef.current = true;
    const onPageHide = (event: PageTransitionEvent) => {
      const session = sessionRef.current;
      // A late finalize must never seal an older checkpoint before the
      // serializer or a token-rotating upload can publish its successor.
      if (
        event.persisted ||
        !session ||
        !stillOwns(session) ||
        finishing.current ||
        record.holdsUnsavedWork() ||
        pendingWrites.current > 0
      ) {
        return;
      }
      finishing.current = true;
      detached(finishDetachedSession(session), "docx.page-hide");
    };
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      isMountedRef.current = false;
      pendingDecision.current?.(false);
      const session = sessionRef.current;
      // Read the suggestions again once the draft is left: only the server
      // knows which of them it holds.
      if (session) {
        detached(
          leaveDocxDraft(
            session.draft,
            checkpointQueueRef.current ?? Promise.resolve(),
          ).then((hasReleasedRows) => {
            if (hasReleasedRows) {
              readSuggestionsAgain();
            }
            return undefined;
          }),
          "use-edit-session.leave-draft",
        );
      }
      // The server owns interrupted checkpoints, including an upload in flight.
      if (
        !session ||
        !stillOwns(session) ||
        hasDraft.current ||
        finishing.current ||
        pendingWrites.current > 0 ||
        record.holdsUnsavedWork()
      ) {
        return;
      }

      sessionRef.current = null;
      detached(
        finishDetachedSession(session),
        "use-edit-session.release-edit-session",
      );
    };
  });

  /**
   * The server says the session is over. False when the document still holds
   * text only this tab has: leaving then offers it as a download first.
   */
  const releaseEnded = async (draft: DocxDraft): Promise<boolean> => {
    // The refused acceptance is taken back first, and a save on its way may
    // still store or refuse the rest.
    await settleReviewSessionWrites(entityId);
    await checkpointQueueRef.current;
    const session = sessionRef.current;
    if (!isMounted() || session?.draft !== draft || finishing.current) {
      return true;
    }
    if (hasUnstoredOwnEdits(draft)) {
      return false;
    }
    localOnly.current = null;
    unanswered.current = null;
    endDraft(session, "no_changes");
    sessionRef.current = null;
    record.end();
    showKeptCopies();
    setState({ status: "released", reason: "ended" });
    return true;
  };

  const finishWithConflictDecision = async (session: OpenSession) => {
    const send = async (decision?: "discard") =>
      sessionRef.current?.draft === session.draft && stillOwns(session, true)
        ? await finishSession(session, decision)
        : null;
    const response = await finishSessionReliably(send);
    if (
      !response?.error ||
      toAPIError(response.error).code !== DIVERGED_DRAFT ||
      !latestDraft.current ||
      !isMounted()
    ) {
      return response;
    }
    if (!stillOwns(session, true)) {
      return null;
    }
    const discard = await confirmDraftDiscard(
      new File([latestDraft.current], session.fileName, {
        type: DOCX_MIME_TYPE,
      }),
      true,
    );
    return discard ? await send("discard") : null;
  };

  const finalizeSession = async (
    text: "any" | "stored",
  ): Promise<FinishOutcome> => {
    // A checkpoint still in flight rotates the session token when it lands;
    // a finalize sent beside it would carry the old token and be refused as
    // a take-over. Join the checkpoint queue, then read the session.
    await (checkpointQueueRef.current ?? Promise.resolve());
    const session = sessionRef.current;
    if (localOnly.current) {
      return "stays";
    }
    if (!session) {
      return "finished";
    }

    finishing.current = true;
    setState({ status: "saving" });

    const sent = await Result.tryPromise(
      async () => await finishWithConflictDecision(session),
    );
    finishing.current = false;
    // Shown before this finish answers: a finish begun in between would restore
    // the "saving" it found.
    const restore = () =>
      flushSync(() =>
        setState(
          state.status === "editing"
            ? { ...state, sessionToken: session.sessionToken }
            : state,
        ),
      );
    const noticeId = finishNoticeId(fieldId);
    if (Result.isError(sent)) {
      notifyUserError(
        sent.error,
        getTranslator()("folio.editSaveFailedTitle"),
        { id: noticeId },
      );
      restore();
      return "stays";
    }
    const response = sent.value;
    if (!response) {
      restore();
      return "stays";
    }
    if (response.error) {
      const error = toAPIError(response.error);
      const refusal = storedEditRefusal(error);
      if (
        refusal !== null &&
        // Asking again never ends an edit that is gone: its text needs a copy.
        (text === "stored" || (error.status === 404 && hasDraft.current))
      ) {
        if (refusal === "left to the server") {
          leftToServer.current = session.draft;
        }
        restore();
        return refusal;
      }
      const released = resolveTakenOverSession({
        hasUnsavedChanges: isDirty,
        status: response.error.status,
      });
      if (released && error.code === "desktop_edit_session_taken_over") {
        endDraft(session, "no_changes");
        sessionRef.current = null;
        showKeptCopies();
        setState(released);
      } else {
        const t = getTranslator();
        if (error.code === STORAGE_FULL_CODE) {
          onStorageFull();
          notifyUserError(error, t("folio.notSavedStorageFull"), {
            id: noticeId,
            description: t("folio.storageFullVersionDescription"),
          });
        } else {
          notifyUserError(error, t("folio.editSaveFailedTitle"), {
            id: noticeId,
          });
        }
        restore();
      }
      return "stays";
    }
    stellaToast.close(noticeId);
    sessionRef.current = null;
    endDraft(session, response.data.outcome);
    record.end();
    showKeptCopies();

    const finalizedFieldId =
      response.data.outcome === "finalized" ? response.data.fieldId : fieldId;
    finished.current = { from: fieldId, to: finalizedFieldId };
    await Promise.all(
      [
        invalidateChangedEntities({
          queryClient,
          workspaceId,
          entityIds: [entityId],
        }),
        queryClient.invalidateQueries({
          queryKey: filesKeys.byFieldId({
            workspaceId,
            fieldId,
            purpose: "native-display",
          }),
        }),
        queryClient.invalidateQueries({
          queryKey: filesKeys.metadataByFieldId({
            workspaceId,
            fieldId,
            purpose: "native-display",
          }),
        }),
        finalizedFieldId !== fieldId
          ? queryClient.invalidateQueries({
              queryKey: filesKeys.byFieldId({
                workspaceId,
                fieldId: finalizedFieldId,
                purpose: "native-display",
              }),
            })
          : null,
        finalizedFieldId !== fieldId
          ? queryClient.invalidateQueries({
              queryKey: filesKeys.metadataByFieldId({
                workspaceId,
                fieldId: finalizedFieldId,
                purpose: "native-display",
              }),
            })
          : null,
      ].filter((promise) => promise !== null),
    );

    setState({ status: "idle" });
    onFinalized?.(response.data);
    return "finished";
  };

  const finalizeText = async (text: "any" | "stored") => {
    const draft = sessionRef.current?.draft;
    const finish = async () => await finalizeSession(text);
    return draft === undefined
      ? await finish()
      : await finishDocxDraft(draft, finish);
  };

  const resetError = () => {
    setState((current) => {
      if (current.status !== "error") {
        return current;
      }
      return { status: "idle" };
    });
  };

  return {
    conflict,
    state,
    /** Whether the current edit session has user-visible changes. */
    isDirty,
    /** Whether the open session has text on the server that is no version. */
    hasStoredDraft: () => hasDraft.current,
    /** The version this edit became, while the page still names the old one. */
    finishedVersion: () =>
      finished.current?.from === fieldId ? finished.current.to : null,
    /** Acquire lock and load the DOCX. */
    open,
    /** Whether the server has the document the editor shows. */
    record,
    /** Whether the edit holds text no version has yet, stored or not. */
    holdsUnfinishedEdit: () =>
      record.holdsUnsavedWork() ||
      (sessionRef.current !== null &&
        hasDraft.current &&
        sessionRef.current.draft !== leftToServer.current),
    /** Keep the text of a document the editor could not write. */
    keepUnwritten,
    watchMember,
    /** The kept copy whose text this session already shows, if it has one. */
    copyInHand,
    confirmedCopy,
    /** Upload these bytes; `record` learns what that means for the document. */
    saveCheckpoint,
    /** Finalize: flush checkpoint, create new version, release lock. "ended"
     *  when the edit is gone and no version has its stored text. */
    finalize: async () => {
      const outcome = await finalizeText("any");
      return outcome === "ended" ? outcome : outcome === "finished";
    },
    /** Whether the server has confirmed the very text on screen, and no version
     *  has it yet. */
    holdsStoredEdit: () =>
      sessionRef.current !== null &&
      hasDraft.current &&
      unanswered.current === null &&
      !record.holdsUnsavedWork(),
    /** Makes the version of what is stored, without a save before it. */
    finalizeStored: async () => await finalizeText("stored"),
    explainBlockedSave: () => {
      const session = sessionRef.current;
      return session !== null && !stillOwns(session, true);
    },
    /** Leave a session the server ended, once the server has all of its text. */
    releaseEnded,
    /** Return to preview after a recoverable open/download failure. */
    resetError,
  };
};

export type EditSession = ReturnType<typeof useEditSession>;
