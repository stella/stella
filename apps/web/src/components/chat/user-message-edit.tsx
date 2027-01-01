import { useRef, useState } from "react";
import type { ReactElement, ReactNode } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Extension } from "@tiptap/core";
import type { Editor } from "@tiptap/core";
import { UndoRedo } from "@tiptap/extensions";
import type { EditorProps } from "@tiptap/pm/view";
import { EditorContent, useEditor, useEditorState } from "@tiptap/react";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import { isChatPastedTextPart } from "@stll/api-contract/chat";
import { createChatPastedTextPart } from "@stll/api-contract/chat-pasted-text";
import { knownUnscannedContentReasons } from "@stll/api-contract/file-scan-warnings";
import { thumbnailPlaceholderOf } from "@stll/api-contract/user-file-url";
import { sleep } from "@stll/concurrency/sleep";
import { Button } from "@stll/ui/button";
import {
  useExternalSyncEffect,
  useLatestCallback,
  useMountEffect,
  useMountLayoutEffect,
} from "@stll/ui/effects";
import { PencilIcon, TextIcon, XIcon } from "@stll/ui/icons";
import { StatusMark } from "@stll/ui/status-mark";
import { stellaToast } from "@stll/ui/toast";

import {
  useCredentialPasteNotice,
  useCredentialSendNotice,
} from "@/components/chat-composer-paste";
import {
  chatComposerHtml,
  createChatComposerSchemaExtensions,
} from "@/components/chat-composer-schema";
import { useChatEditorManager } from "@/components/chat-editor-provider";
import { containsCredentialCandidate } from "@/components/chat-secret-candidate.logic";
import { AttachmentChip } from "@/components/chat/attachment-chip";
import { ChatThumbnailCard } from "@/components/chat/chat-image-attachment";
import type { PersistedChatMessage } from "@/components/chat/chat-ui-tools-types";
import {
  createUserMessageEditDraft,
  createUserMessageEditSessions,
  hasUserMessageEditContent,
  userMessageEditHandoff,
  userMessageEditNoticeKey,
} from "@/components/chat/user-message-edit.logic";
import type {
  OpenUserMessageEditSession,
  UserMessageEdit,
  UserMessageEditAttachment,
  UserMessageEditDraft,
  UserMessageEditFailure,
  UserMessageEditOutcome,
  UserMessageEditSession,
} from "@/components/chat/user-message-edit.logic";
import { DocumentIcon } from "@/components/document-icon";
import { UnscannedContentMark } from "@/components/inspector/unscanned-content-notice";
import { isChatThreadGone } from "@/features/chat/chat-thread-presence";
import {
  type LocalFilesUndoMessage,
  localFilesUndoOptions,
  readLocalFilesUndoWithDiff,
  requestLocalFilesUndo,
} from "@/features/chat/local-files-undo";
import {
  editDiffDecision,
  editRestartsConversation,
  editSubmitAction,
  followLocalFilesUndo,
  type LocalFilesUndoProblemKey,
  localFilesUndoProblemKey,
} from "@/features/chat/local-files-undo.logic";
import { readClientClockMs } from "@/hooks/client-clock";
import { useUnsavedWork } from "@/hooks/use-unsaved-work";
import { useFormatter } from "@/i18n/formatting-context";
import { getAnalytics } from "@/lib/analytics/provider";
import { useMaybeAuthenticatedUser } from "@/lib/authenticated-user-context";
import type { ChatThreadRef } from "@/lib/chat-thread-ref";
import { detached } from "@/lib/detached";
import { notifyUserError } from "@/lib/errors/user-toast";
import {
  apiFileUrl,
  USER_FILE_RENDITION,
  userFileOf,
} from "@/lib/files/api-file-source";
import type { MediaSource } from "@/lib/files/api-file-source";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { createUuid } from "@/lib/uuid";

/** What a transcript does when the user edits one of their sent messages. */
export type UserMessageEditActions = {
  /** The thread the edited messages belong to. */
  threadId: string;
  /** The editor opened; a running turn is stopped first. */
  onStart: () => void;
  /** Open an edit session for `messageId`, the message's current one from
   *  now on. */
  openSession: (messageId: string) => OpenUserMessageEditSession;
  /** The edit session `sessionId` opened its form: queued prompts wait. The
   *  release it returns runs when that form closes and lifts only that
   *  session's hold. */
  holdQueue: (sessionId: string) => () => void;
  /** Replace the message with the edit and run the assistant again; resolves
   *  with how the server answered. Whatever it does to the page once the
   *  server answered runs through `session`. */
  onSubmit: (
    messageId: string,
    edit: UserMessageEdit,
    session: UserMessageEditSession,
  ) => Promise<UserMessageEditOutcome>;
};

/**
 * The edit actions a page hands its transcript, built from its chat session:
 * one stable object, so the transcript's edit actions do not re-render while
 * a turn streams. An edit is a send, so the session asks its send gate first.
 *
 * It owns the page's edit sessions, and with them the one path for an edit
 * whose message leaves the thread, whatever removed it (a refused edit's
 * reload, another tab's edit, a rejoin, a refetch): the current session's
 * latest draft goes into the thread's composer with the target-missing
 * notice, and the session ends. `messages` is the thread as the page shows
 * it; checking it costs nothing while no edit is open.
 */
export const useUserMessageEditActions = ({
  editUserMessage,
  holdQueueForMessageEdit,
  messages,
  startUserMessageEdit,
  threadRef,
}: {
  editUserMessage: (
    messageId: string,
    edit: UserMessageEdit,
    sessionId: string,
  ) => Promise<UserMessageEditOutcome>;
  holdQueueForMessageEdit: UserMessageEditActions["holdQueue"];
  messages: readonly Pick<PersistedChatMessage, "id">[];
  startUserMessageEdit: UserMessageEditActions["onStart"];
  threadRef: ChatThreadRef;
}): UserMessageEditActions => {
  const t = useTranslations();
  const format = useFormatter();
  const { restoreMessageDraftIntoThread, returnMessageToThread } =
    useChatEditorManager();
  const [sessions] = useState(() => createUserMessageEditSessions(createUuid));
  // Bumped when the server answered an edit: the thread then shown, once it
  // has rendered, decides whether that edit's message is still there.
  const [answeredEdits, setAnsweredEdits] = useState(0);
  const handOrphansOn = useLatestCallback(
    (shown: readonly Pick<PersistedChatMessage, "id">[]) => {
      if (!sessions.hasOpen()) {
        return;
      }
      const orphans = sessions.takeOrphans(new Set(shown.map(({ id }) => id)));
      for (const orphan of orphans) {
        const { composer, storedFiles } = userMessageEditHandoff(orphan);
        restoreMessageDraftIntoThread(threadRef, composer);
        // A stored file cannot go back into the composer: the notice names
        // every one that did not come back, so none is lost unseen.
        stellaToast.warning(
          storedFiles.length === 0
            ? t("chat.editMessageRefusedTargetMissing")
            : t("chat.editMessageRefusedTargetMissingFiles", {
                files: format.list(
                  storedFiles.map(
                    (filename) => filename ?? t("chat.attachment"),
                  ),
                ),
              }),
        );
      }
    },
  );
  // The thread the page shows changed, or an edit was answered: an open
  // edit whose message left the thread goes on. The sessions are the
  // external system kept in step with the rendered thread here.
  useExternalSyncEffect(() => {
    handOrphansOn(messages);
  }, [answeredEdits, handOrphansOn, messages]);
  // The page gives way to the notice of a chat that is gone, which shows the
  // thread's draft: what an open edit holds goes there.
  const handAllOn = useLatestCallback(() => {
    if (!isChatThreadGone(threadRef.threadId)) {
      return;
    }
    for (const edit of sessions.takeAll()) {
      returnMessageToThread(threadRef, userMessageEditHandoff(edit).composer);
    }
  });
  // A layout effect of the page, so it runs before the forms under it end
  // their sessions.
  useMountLayoutEffect(() => handAllOn);
  const onStart = useLatestCallback(() => {
    startUserMessageEdit();
  });
  const openSession = useLatestCallback((messageId: string) =>
    sessions.open(messageId),
  );
  const holdQueue = useLatestCallback((sessionId: string) =>
    holdQueueForMessageEdit(sessionId),
  );
  const onSubmit = useLatestCallback(
    async (
      messageId: string,
      edit: UserMessageEdit,
      session: UserMessageEditSession,
    ): Promise<UserMessageEditOutcome> => {
      // While the request is out the page shows a rewound thread; once the
      // server answered, the thread it shows decides whether the message
      // is still there.
      const outcome = await sessions.whileSending(
        session,
        async () => await editUserMessage(messageId, edit, session.id),
      );
      setAnsweredEdits((count) => count + 1);
      return outcome;
    },
  );
  const [handlers] = useState(() => ({
    holdQueue,
    onStart,
    onSubmit,
    openSession,
  }));
  const { threadId } = threadRef;
  return { ...handlers, threadId };
};

const attachmentTitle = (
  attachment: UserMessageEditAttachment,
  fallback: string,
): string => {
  const { part } = attachment;
  if (isChatPastedTextPart(part)) {
    return (
      part.content
        .split(/\r\n|\r|\n/u)
        .find((line) => line.trim().length > 0) ?? fallback
    );
  }
  return part.metadata?.filename ?? fallback;
};

const attachmentMimeType = ({ part }: UserMessageEditAttachment): string =>
  !isChatPastedTextPart(part) &&
  "mimeType" in part.source &&
  typeof part.source.mimeType === "string"
    ? part.source.mimeType
    : "application/octet-stream";

/** Enter sends the edit and Escape cancels it; Shift+Enter keeps the
 *  composer's line break. */
const UserMessageEditKeys = Extension.create<{
  onCancel: () => void;
  onSubmit: (editor: Editor) => void;
}>({
  name: "userMessageEditKeys",
  priority: 1000,
  addOptions() {
    return { onCancel: () => undefined, onSubmit: () => undefined };
  },
  addKeyboardShortcuts() {
    return {
      Enter: () => {
        this.options.onSubmit(this.editor);
        return true;
      },
      Escape: () => {
        this.options.onCancel();
        return true;
      },
    };
  },
});

/** A message nobody can read the undo of here: its read never runs. */
const NO_UNDO_TARGET: LocalFilesUndoMessage = {
  activeOrganizationId: "",
  userId: "",
  threadId: "",
  messageId: "",
};

/**
 * Inline confirmation shown when submitting an edit whose local folder has
 * changed since the message. The safe choice (`Send, keep files`) receives
 * initial focus so pressing Enter never reverts files by accident.
 */
const RevertFilesConfirmRow = ({
  changedFileCount,
  onBack,
  onKeepAndSend,
  onRevertAndSend,
  problemKey,
}: {
  changedFileCount: number | null;
  onBack: () => void;
  onKeepAndSend: () => void;
  onRevertAndSend: () => void;
  problemKey: LocalFilesUndoProblemKey | null;
}) => {
  const t = useTranslations();
  return (
    <div
      className="border-border bg-muted-subtle flex flex-col gap-2 rounded-lg border px-3 py-2.5"
      data-local-files-revert-confirm=""
    >
      <div className="flex flex-col gap-0.5">
        <p className="text-foreground text-xs font-medium">
          {changedFileCount !== null
            ? t("chat.localFilesUndo.confirmCount", { count: changedFileCount })
            : t("chat.localFilesUndo.confirmUnknown")}
        </p>
        <p className="text-muted-foreground text-xs">
          {t("chat.localFilesUndo.optionHint")}
        </p>
        {problemKey !== null && (
          <p className="text-destructive pt-1 text-xs" role="alert">
            {t(problemKey)}
          </p>
        )}
      </div>
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button onClick={onBack} size="sm" variant="ghost">
          {t("common.back")}
        </Button>
        <Button onClick={onRevertAndSend} size="sm" variant="outline">
          {t("chat.localFilesUndo.sendAndRevert")}
        </Button>
        <Button autoFocus onClick={onKeepAndSend} size="sm">
          {t("chat.localFilesUndo.sendKeepFiles")}
        </Button>
      </div>
    </div>
  );
};

/** Status line while checking folder changes or waiting on an undo. */
const LocalFilesStatusLine = ({ label }: { label: string }) => (
  <p
    className="text-muted-foreground flex items-center gap-1.5 text-xs"
    role="status"
  >
    {/* A settled mark beside the text: the turn status owner is the chat's only live indicator. */}
    <StatusMark status="pending" />
    {label}
  </p>
);

/** A kept file's chip says what was not scanned of it, as in the thread. */
const AttachmentUnscannedContent = ({
  part,
}: {
  part: UserMessageEditAttachment["part"];
}) =>
  isChatPastedTextPart(part) ? null : (
    <UnscannedContentMark
      reasons={knownUnscannedContentReasons(part.metadata?.unscannedContent)}
    />
  );

type UserMessageEditFormProps = {
  draft: UserMessageEditDraft;
  /** Someone else's message being edited, by its author's name. */
  authorName: string | null | undefined;
  /** The edited message and its thread: an edit from it may first undo the
   *  file changes made on the member's computer since. */
  messageId: string;
  threadId: string;
  isGenerating: boolean;
  onCancel: () => void;
  /** Runs once the form is open; the release it returns runs when it
   *  closes. */
  onHold: () => () => void;
  onSubmit: (edit: UserMessageEdit) => Promise<UserMessageEditOutcome>;
  /** The edit session the form belongs to; the form's reaction to an
   *  answer runs through it. */
  session: UserMessageEditSession;
};

/**
 * The sent message, back in an editor with the composer's own content: its
 * paragraphs, line breaks, bold text and chips load as the composer holds
 * them, and sending writes the markup a new message would carry.
 */
const sendDisabledKey = ({
  sending,
  isGenerating,
}: {
  sending: boolean;
  isGenerating: boolean;
}) => {
  if (sending) {
    return "common.sending";
  }
  return isGenerating
    ? "chat.answerEdit.waitForAnswer"
    : "chat.sendPromptEmpty";
};

type UserMessageEditAttachmentsProps = {
  attachments: readonly UserMessageEditAttachment[];
  onRemove: (id: string) => void;
  sending: boolean;
};

const UserMessageEditAttachments = ({
  attachments,
  onRemove,
  sending,
}: UserMessageEditAttachmentsProps) => {
  const t = useTranslations();
  if (attachments.length === 0) {
    return null;
  }
  return (
    <div className="flex flex-wrap items-start gap-2">
      {attachments.map((attachment) => {
        const title = attachmentTitle(attachment, t("chat.attachment"));
        const pasted = isChatPastedTextPart(attachment.part);
        const mimeType = attachmentMimeType(attachment);
        const removeLabel = t("chat.editMessageRemoveAttachment", {
          name: title,
        });
        const removeAttachment = () => onRemove(attachment.id);
        const remove = sending
          ? undefined
          : { label: removeLabel, onRemove: removeAttachment };
        if (!isChatPastedTextPart(attachment.part)) {
          const url = attachment.part.source.value;
          const content = userFileOf(url, USER_FILE_RENDITION.content);
          const placeholder =
            thumbnailPlaceholderOf(attachment.part.metadata?.placeholder) ??
            undefined;
          const thumbnail =
            placeholder === undefined
              ? null
              : userFileOf(url, USER_FILE_RENDITION.thumbnail);
          if (mimeType.startsWith("image/")) {
            const full: MediaSource | undefined =
              content === null
                ? undefined
                : { type: "api_file", file: content };
            return (
              <ChatThumbnailCard
                filename={title}
                key={attachment.id}
                mimeType={mimeType}
                open={{ type: "image_preview", full }}
                placeholder={placeholder}
                remove={remove}
                thumbnail={
                  thumbnail === null
                    ? full
                    : { type: "api_file", file: thumbnail }
                }
              />
            );
          }
          // A document shows its first page only when one was generated.
          if (thumbnail !== null) {
            return (
              <ChatThumbnailCard
                filename={title}
                key={attachment.id}
                mimeType={mimeType}
                notice={<AttachmentUnscannedContent part={attachment.part} />}
                open={
                  content === null
                    ? { type: "none" }
                    : { type: "link", href: apiFileUrl(content) }
                }
                placeholder={placeholder}
                remove={remove}
                thumbnail={{ type: "api_file", file: thumbnail }}
              />
            );
          }
        }
        return (
          <AttachmentChip
            // A sent draft is read-only until the server answers.
            actions={
              sending
                ? []
                : [
                    {
                      type: "remove",
                      label: removeLabel,
                      icon: ({ className }) => (
                        <XIcon aria-hidden="true" className={className} />
                      ),
                      onClick: removeAttachment,
                    },
                  ]
            }
            icon={({ className }) =>
              pasted ? (
                <TextIcon aria-hidden="true" className={className} />
              ) : (
                <DocumentIcon className={className} mimeType={mimeType} />
              )
            }
            key={attachment.id}
            kind={pasted ? "pasted_text" : "file"}
            notice={<AttachmentUnscannedContent part={attachment.part} />}
            title={title}
          />
        );
      })}
    </div>
  );
};

type EditSubmitPhase =
  | { type: "editing" }
  | { type: "checking_files"; pendingEdit: UserMessageEdit }
  | {
      type: "confirm_revert";
      pendingEdit: UserMessageEdit;
      changedFileCount: number | null;
      problemKey: LocalFilesUndoProblemKey | null;
    }
  | {
      type: "undoing";
      pendingEdit: UserMessageEdit;
      changedFileCount: number | null;
    }
  | { type: "sending" };

type UseEditSubmitOptions = {
  attachments: readonly UserMessageEditAttachment[];
  isGenerating: boolean;
  messageId: string;
  onSubmit: (edit: UserMessageEdit) => Promise<UserMessageEditOutcome>;
  session: UserMessageEditSession;
  threadId: string;
};

/** Owns the on-submit count-only diff check, inline revert confirmation, and submit flow. */
const useUserMessageEditSubmit = ({
  attachments,
  isGenerating,
  messageId,
  onSubmit,
  session,
  threadId,
}: UseEditSubmitOptions) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const user = useMaybeAuthenticatedUser();
  const [phase, setPhase] = useState<EditSubmitPhase>({ type: "editing" });
  const [openedAt] = useState(readClientClockMs);
  const undoTarget: LocalFilesUndoMessage | null =
    user === null
      ? null
      : {
          activeOrganizationId: user.activeOrganizationId,
          userId: user.id,
          threadId,
          messageId,
        };
  const undoOptions = localFilesUndoOptions(undoTarget ?? NO_UNDO_TARGET, {
    followedSince: openedAt,
    follow: phase.type !== "undoing",
  });
  const undoRead = queryView(
    useQuery({ ...undoOptions, enabled: undoTarget !== null }),
  );
  useQueryViewError(undoRead, "UserMessageEdit:localFilesUndo");
  // A read that failed or has not arrived offers nothing: the edit alone.
  const read = undoRead.type === "items" ? undoRead.items : undefined;
  /** Whether this form's edit session is still the open one. */
  const sessionOpen = () => {
    let open = false;
    session.run(() => {
      open = true;
    });
    return open;
  };
  /** Ask for the undo and follow it while this form's session is open. */
  const undoFilesFirst = async (target: LocalFilesUndoMessage) =>
    await Result.tryPromise(
      async () =>
        await followLocalFilesUndo({
          request: async () => await requestLocalFilesUndo(target),
          read: async () =>
            await Result.tryPromise(
              async () =>
                await queryClient.query({ ...undoOptions, staleTime: 0 }),
            ),
          wait: async (ms) => {
            await sleep(ms);
            return sessionOpen();
          },
          now: readClientClockMs,
        }),
    );
  // Read by the editor's key handler, which can run before a render commits:
  // a second Enter while an edit is in flight never sends it twice.
  const inFlight = useRef(false);
  const [failure, setFailure] = useState<UserMessageEditFailure | null>(null);
  const dispatchSubmit = useLatestCallback(
    async ({
      edit,
      revertFiles,
      changedFileCount,
    }: {
      edit: UserMessageEdit;
      revertFiles: boolean;
      changedFileCount: number | null;
    }) => {
      inFlight.current = true;
      setFailure(null);
      const undoFirst = revertFiles ? undoTarget : null;
      setPhase(
        undoFirst !== null
          ? { type: "undoing", pendingEdit: edit, changedFileCount }
          : { type: "sending" },
      );
      if (undoFirst !== null) {
        const followed = await undoFilesFirst(undoFirst);
        if (followed.isErr()) {
          getAnalytics().captureError(followed.error, {
            fingerprintKey: "UserMessageEdit:undoLocalFiles",
            scope: {
              type: "handler",
              handlerId: "UserMessageEdit:undoLocalFiles",
            },
          });
          session.run(() => {
            inFlight.current = false;
            setPhase({
              type: "confirm_revert",
              pendingEdit: edit,
              changedFileCount,
              problemKey: null,
            });
            notifyUserError(followed.error, t("errors.actionFailed"));
          });
          return;
        }
        const end = followed.value;
        if (end.type !== "restored") {
          session.run(() => {
            inFlight.current = false;
            if (end.type === "abandoned") {
              setPhase({ type: "editing" });
              return;
            }
            setPhase({
              type: "confirm_revert",
              pendingEdit: edit,
              changedFileCount,
              problemKey: localFilesUndoProblemKey(end),
            });
          });
          return;
        }
        // The form may have closed while the undo was followed: a closed
        // or replaced edit sends nothing, the folder stays restored.
        if (!sessionOpen()) {
          return;
        }
        setPhase({ type: "sending" });
      }
      const outcome = await onSubmit(edit);
      if (outcome.type !== "accepted") {
        session.run(() => {
          inFlight.current = false;
          setPhase({ type: "editing" });
          setFailure(outcome.type === "choice-unsettled" ? null : outcome);
        });
      }
    },
  );
  // The editor outlives a render, so its handlers read the latest props.
  const sendFrom = useLatestCallback((current: Editor) => {
    const edit: UserMessageEdit = {
      attachments: attachments.map(({ part }) => part),
      html: chatComposerHtml(current),
    };
    if (!hasUserMessageEditContent(edit) || isGenerating || inFlight.current) {
      return;
    }
    const action = editSubmitAction(read);
    switch (action.type) {
      case "send":
        detached(
          dispatchSubmit({ edit, revertFiles: false, changedFileCount: null }),
          "user-message-edit.submit",
        );
        return;
      case "wait_pending_undo":
        detached(
          dispatchSubmit({ edit, revertFiles: true, changedFileCount: null }),
          "user-message-edit.submit",
        );
        return;
      case "check_diff": {
        if (undoTarget === null) {
          detached(
            dispatchSubmit({
              edit,
              revertFiles: false,
              changedFileCount: null,
            }),
            "user-message-edit.submit",
          );
          return;
        }
        inFlight.current = true;
        setFailure(null);
        setPhase({ type: "checking_files", pendingEdit: edit });
        detached(
          (async () => {
            const diffRead = await Result.tryPromise(
              async () => await readLocalFilesUndoWithDiff(undoTarget),
            );
            if (!sessionOpen()) {
              return;
            }
            if (diffRead.isErr()) {
              // Safe fallback: if the count-only diff check fails while files
              // were available, ask without a count rather than silently
              // keeping or reverting files.
              session.run(() => {
                inFlight.current = false;
                setPhase({
                  type: "confirm_revert",
                  pendingEdit: edit,
                  changedFileCount: null,
                  problemKey: null,
                });
              });
              return;
            }
            const decision = editDiffDecision(diffRead.value);
            switch (decision.type) {
              case "send":
                await dispatchSubmit({
                  edit,
                  revertFiles: false,
                  changedFileCount: null,
                });
                return;
              case "confirm":
                session.run(() => {
                  inFlight.current = false;
                  setPhase({
                    type: "confirm_revert",
                    pendingEdit: edit,
                    changedFileCount: decision.changedFileCount,
                    problemKey: null,
                  });
                });
                return;
              default:
                decision satisfies never;
                panic("Unhandled edit diff decision");
            }
          })(),
          "user-message-edit.check-diff",
        );
        return;
      }
      default:
        action satisfies never;
        panic("Unhandled edit submit action");
    }
  });
  return { dispatchSubmit, failure, phase, read, sendFrom, setPhase };
};

const UserMessageEditForm = ({
  authorName,
  draft,
  isGenerating,
  messageId,
  onCancel,
  onHold,
  onSubmit,
  session,
  threadId,
}: UserMessageEditFormProps) => {
  const t = useTranslations();
  const [attachments, setAttachments] = useState(draft.attachments);
  const { dispatchSubmit, failure, phase, read, sendFrom, setPhase } =
    useUserMessageEditSubmit({
      attachments,
      isGenerating,
      messageId,
      onSubmit,
      session,
      threadId,
    });
  // While the form is open the session holds its queued prompts.
  useMountEffect(onHold);
  // An edit is a sent message: it is held, as one from the composer is, when
  // its text looks like a credential.
  const warnCredentialSend = useCredentialSendNotice();
  const submitFrom = useLatestCallback((current: Editor) => {
    if (phase.type !== "editing") {
      return;
    }
    if (containsCredentialCandidate(current.getText())) {
      // "Send anyway" can come after the form closed (its editor is gone):
      // it sends only while this edit's session is still open.
      warnCredentialSend({
        sendAnyway: () => {
          session.run(() => {
            sendFrom(current);
          });
        },
      });
      return;
    }
    sendFrom(current);
  });
  const cancel = useLatestCallback(() => {
    if (phase.type === "confirm_revert") {
      setPhase({ type: "editing" });
      return;
    }
    onCancel();
  });
  // A long paste travels as a pasted-text attachment, as from the composer.
  const addPastedText = useLatestCallback((text: string) => {
    setAttachments((current) => [
      ...current,
      { id: createUuid(), part: createChatPastedTextPart(text) },
    ]);
  });
  const warnCredential = useCredentialPasteNotice();
  const [extensions] = useState(() => [
    // The composer's schema and its paste pipeline: a paste lands here as it
    // lands in a new message.
    ...createChatComposerSchemaExtensions({
      onChip: addPastedText,
      onCredential: warnCredential,
    }),
    UndoRedo,
    UserMessageEditKeys.configure({ onCancel: cancel, onSubmit: submitFrom }),
  ]);
  const [editorProps] = useState<EditorProps>(() => ({
    attributes: {
      role: "textbox",
      "aria-multiline": "true",
      "aria-label": t("chat.editMessageInput"),
      dir: "auto",
      // 16px on phones: iOS zooms the page into smaller focused text.
      class:
        "min-h-10 text-base wrap-anywhere focus-visible:outline-none sm:text-sm",
    },
  }));
  const editor = useEditor({
    content: draft.content,
    editorProps,
    extensions,
  });
  // In the commit that shows the field: tiptap's `autofocus` moves the caret
  // two tasks later, into a selection the user may have made by then.
  useMountLayoutEffect(() => {
    editor
      .chain()
      .setTextSelection(editor.state.doc.content.size)
      .scrollIntoView()
      .run();
    editor.view.focus();
  });
  const html = useEditorState({
    editor,
    selector: ({ editor: current }) => chatComposerHtml(current),
  });
  // The session keeps the form's current draft, so it survives the form if
  // the message leaves the thread. Written as the form changes; nothing
  // reads it then, so nothing re-renders.
  useExternalSyncEffect(() => {
    session.mirror({ attachments: attachments.map(({ part }) => part), html });
  }, [attachments, html, session]);
  const locked = phase.type !== "editing";
  // While a send or confirmation is active the draft is read-only: what goes
  // to the server is what the user sees, and an accepted edit closes nothing
  // the user changed since. Going back or a refusal hands it back.
  useExternalSyncEffect(() => {
    editor.setEditable(!locked);
  }, [editor, locked]);
  // A changed edit is unsaved work: closing the tab asks first. The markup
  // compares formatting and chips too, not only the text.
  const [openedHtml] = useState(html);
  useUnsavedWork({
    guard: "unload",
    isDirty: html !== openedHtml || attachments !== draft.attachments,
    surface: "chat-message-edit",
  });
  const sending =
    phase.type === "checking_files" ||
    phase.type === "undoing" ||
    phase.type === "sending";
  const canSend =
    hasUserMessageEditContent({
      attachments: attachments.map(({ part }) => part),
      html,
    }) &&
    !isGenerating &&
    !locked;

  return (
    <div className="flex w-full min-w-0 flex-col gap-2" data-chat-message-edit>
      <UserMessageEditAttachments
        attachments={attachments}
        onRemove={(id) => {
          setAttachments(
            attachments.filter((candidate) => candidate.id !== id),
          );
        }}
        sending={locked}
      />
      <div className="border-input bg-background focus-within:border-ring focus-within:ring-ring-soft rounded-lg border px-2.5 py-2 focus-within:ring-3">
        <EditorContent editor={editor} />
      </div>
      <p className="text-muted-foreground text-xs">
        {authorName === undefined
          ? t("chat.editMessageNotice")
          : t("chat.share.editOthersMessageNotice", {
              name: authorName ?? t("avt.history.formerMember"),
            })}
      </p>
      {editRestartsConversation(read) && (
        <p className="text-muted-foreground text-xs">
          {t("chat.localFilesUndo.conversationRestarts")}
        </p>
      )}
      {phase.type === "checking_files" && (
        <LocalFilesStatusLine label={t("chat.localFilesUndo.checking")} />
      )}
      {phase.type === "undoing" && (
        <LocalFilesStatusLine label={t("chat.localFilesUndo.pending")} />
      )}
      {failure !== null && (
        <p className="text-destructive text-xs" role="alert">
          {failure.type === "shared-chat-refused"
            ? failure.message
            : t(userMessageEditNoticeKey(failure))}
        </p>
      )}
      {phase.type === "confirm_revert" ? (
        <RevertFilesConfirmRow
          changedFileCount={phase.changedFileCount}
          onBack={() => {
            setPhase({ type: "editing" });
            editor.commands.focus("end");
          }}
          onKeepAndSend={() => {
            detached(
              dispatchSubmit({
                edit: phase.pendingEdit,
                revertFiles: false,
                changedFileCount: phase.changedFileCount,
              }),
              "user-message-edit.submit-keep-files",
            );
          }}
          onRevertAndSend={() => {
            detached(
              dispatchSubmit({
                edit: phase.pendingEdit,
                revertFiles: true,
                changedFileCount: phase.changedFileCount,
              }),
              "user-message-edit.submit-revert-files",
            );
          }}
          problemKey={phase.problemKey}
        />
      ) : (
        <div className="flex justify-end gap-2">
          <Button onClick={onCancel} size="sm" variant="ghost">
            {t("common.cancel")}
          </Button>
          <Button
            disabled={!canSend}
            disabledReason={t(sendDisabledKey({ sending, isGenerating }))}
            enterSends
            onClick={() => {
              submitFrom(editor);
            }}
            size="sm"
          >
            {t("chat.sendPrompt")}
          </Button>
        </div>
      )}
    </div>
  );
};

type UserMessageEditOptions = {
  /** Omitted on surfaces that offer no editing. */
  actions: UserMessageEditActions | undefined;
  /**
   * In a shared chat, the name of the message's author when it is someone
   * else (null once they left the organization): the edit says whose message
   * it changes. Undefined for one's own.
   */
  authorName?: string | null | undefined;
  /** A turn still runs: the edit can be sent once it has stopped. */
  isGenerating: boolean;
  message: Pick<PersistedChatMessage, "id" | "parts" | "role">;
};

/**
 * The edit action of a sent user message: `editor` is its pencil, or while
 * editing the form that holds the message's content and attachments, shown in
 * place of the message body (`editing`). Cancel puts the message back as it
 * was; send replaces it, dropping every later turn.
 */
export const useUserMessageEdit = ({
  actions,
  authorName,
  isGenerating,
  message,
}: UserMessageEditOptions): {
  editing: boolean;
  editor: ReactElement | null;
} => {
  const t = useTranslations();
  // Every opening of the form is its own session (`actions.openSession`):
  // what an answer does to the page applies only while the session that
  // asked is still the message's open one.
  const [open, setOpen] = useState<{
    draft: UserMessageEditDraft;
    session: OpenUserMessageEditSession;
  } | null>(null);

  if (actions === undefined || message.role !== "user") {
    return { editing: false, editor: null };
  }

  if (open !== null) {
    const { draft, session } = open;
    const close = () => {
      session.end();
      setOpen(null);
    };
    const submitEdit = async (
      edit: UserMessageEdit,
    ): Promise<UserMessageEditOutcome> => {
      const outcome = await actions.onSubmit(message.id, edit, session);
      // The sent copy takes this message's id and place once the server
      // accepted it; until then, and after any refusal, the form stays open
      // on the draft.
      if (outcome.type === "accepted") {
        session.run(close);
      }
      return outcome;
    };
    return {
      editing: true,
      editor: (
        <UserMessageEditForm
          authorName={authorName}
          draft={draft}
          isGenerating={isGenerating}
          key={session.id}
          onCancel={close}
          messageId={message.id}
          onHold={() => actions.holdQueue(session.id)}
          onSubmit={submitEdit}
          session={session}
          threadId={actions.threadId}
        />
      ),
    };
  }

  return {
    editing: false,
    editor: (
      // Bubbles put the pencil outside their start edge. A heading reserves
      // its width even before hover, so revealing it never reflows a word.
      <span className="absolute end-full bottom-0.5 me-1 opacity-0 transition-opacity group-hover:opacity-100 group-data-[heading=true]/sticky:static group-data-[heading=true]/sticky:ms-1 group-data-[heading=true]/sticky:inline-flex group-data-[heading=true]/sticky:align-middle group-data-[stuck=true]/sticky:hidden focus-within:opacity-100 pointer-coarse:opacity-100">
        <Button
          aria-label={
            authorName === undefined
              ? t("chat.editMessage")
              : t("chat.share.editOthersMessage", {
                  name: authorName ?? t("avt.history.formerMember"),
                })
          }
          onClick={() => {
            actions.onStart();
            setOpen({
              draft: createUserMessageEditDraft(message, createUuid),
              session: actions.openSession(message.id),
            });
          }}
          size="icon-xs"
          variant="ghost"
        >
          <PencilIcon className="size-3.5" />
        </Button>
      </span>
    ),
  };
};

/** A sent user message body with its edit action beside the bubble. */
export const EditableUserMessage = ({
  children,
  ...options
}: UserMessageEditOptions & { children: ReactNode }) => {
  const { editing, editor } = useUserMessageEdit(options);
  if (editing) {
    return editor;
  }
  return (
    <div className="flex min-w-0 flex-col">
      {children}
      {editor}
    </div>
  );
};
