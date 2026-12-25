import { lazy, Suspense, useState } from "react";
import type {
  ComponentProps,
  Dispatch,
  RefObject,
  SetStateAction,
} from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { useLatestCallback } from "@stll/ui/effects";
import { AiActionIcon, ChevronLeftIcon, TextIcon } from "@stll/ui/icons";

import { useChatEditorManager } from "@/components/chat-editor-provider";
import { chatProseElementOf } from "@/components/chat/chat-prose";
import {
  chatQuoteChip,
  chatSelectionActions,
  normalizeChatSelectionText,
} from "@/components/chat/chat-selection-branch.logic";
import type { ChatBranchSource } from "@/components/chat/chat-selection-branch.logic";
import { getAwaitedAssistantMessageId } from "@/components/chat/chat-ui-tools";
import type { ChatUIMessage } from "@/components/chat/chat-ui-tools";
import {
  SidePanelChatAnnouncer,
  SidePanelChatNote,
} from "@/components/chat/side-panel-chat-status";
import { SIDE_PANEL_CHAT_STATUS } from "@/components/chat/side-panel-chat-status.logic";
import { useSidePanelChat } from "@/components/chat/use-request-chat-about";
import { useSelectionCopyControl } from "@/components/copy-control";
import { SelectionToolbar } from "@/components/selection-toolbar";
import { selectionToolbarAnchor } from "@/components/selection-toolbar.logic";
import type { SelectionToolbarAnchor } from "@/components/selection-toolbar.logic";
import type { AnswerEditAnchor } from "@/features/chat/answer-edit/answer-edit-api";
import { AnswerEditPanel } from "@/features/chat/answer-edit/answer-edit-panel";
import type { AnswerSourceSelection } from "@/features/chat/answer-edit/answer-edit-selection";
import { mapAnswerSelection } from "@/features/chat/answer-edit/answer-edit-selection";
import type {
  AnswerFormatEntry,
  AnswerFormatPanelProps,
  AnswerFormattingControls as EagerAnswerFormattingControls,
} from "@/features/chat/answer-edit/answer-format-panel";
import { ChatSelectionActions } from "@/features/chat/answer-edit/chat-selection-actions";
import type { AnswerFormatAvailability } from "@/features/chat/answer-edit/markdown-format.logic";
import { useChatSelectionEvents } from "@/features/chat/answer-edit/use-chat-selection-events";
import type { ChatSelectionReading } from "@/features/chat/answer-edit/use-chat-selection-events";
import { detached } from "@/lib/detached";
import type { ActionDescriptor } from "@/lib/organization/feature-access/action-capabilities.logic";
import { CapabilityAction } from "@/lib/organization/feature-access/capability-actions";

/** `ChatThreadMessages` marks every message it renders with its id. */
const CHAT_MESSAGE_ATTRIBUTE = "data-chat-message-id";

const EMPTY_MESSAGES: readonly ChatUIMessage[] = [];

/** Below `sm` a full row of localized labels outgrows the screen, so the
 *  labels become the buttons' accessible names and the glyphs stay. */
const ACTION_LABEL_CLASS = "max-sm:sr-only";

const REWRITE_ACTION = {
  capability: "ai",
  actionKind: "chat.span-edit",
} as const satisfies ActionDescriptor;

/** Formats are offered only once known to apply; working that out parses
 * the answer, so it waits until a drag settles. */
type FormatOffer =
  | { status: "pending" }
  | {
      status: "ready";
      availability: Record<AnswerFormatEntry, AnswerFormatAvailability>;
    };

type SelectedEdit =
  | { status: "unavailable" }
  | { status: "unsupported" }
  | {
      status: "available";
      anchor: AnswerEditAnchor;
      selection: AnswerSourceSelection;
      formats: FormatOffer;
    };

type Selected = { quote: string; edit: SelectedEdit } & SelectionToolbarAnchor;

type FormatOfferOptions = {
  selection: AnswerSourceSelection;
  previous: SelectedEdit | undefined;
};

const sameSpan = (left: AnswerSourceSelection, right: AnswerSourceSelection) =>
  left.source === right.source &&
  left.start === right.start &&
  left.end === right.end;

/** The offer already worked out for this span, or pending until the rules
 * load for a settled selection (see `requestFormatOffer`). */
const formatOffer = ({
  selection,
  previous,
}: FormatOfferOptions): FormatOffer =>
  previous?.status === "available" &&
  previous.formats.status === "ready" &&
  sameSpan(previous.selection, selection)
    ? previous.formats
    : { status: "pending" };

/** The formatting rules load on demand, keeping them out of the startup
 * bundle; the offer lands only if the selection has not moved meanwhile. */
type FormatOfferRequest = {
  edit: SelectedEdit;
  reading: ChatSelectionReading;
  setSelected: Dispatch<SetStateAction<Selected | null>>;
};

const requestFormatOffer = ({
  edit,
  reading,
  setSelected,
}: FormatOfferRequest) => {
  if (
    reading.type === "dragging" ||
    edit.status !== "available" ||
    edit.formats.status !== "pending"
  ) {
    return;
  }
  const { selection } = edit;
  detached(
    (async () => {
      const { answerFormatAvailability } =
        await import("@/features/chat/answer-edit/markdown-format.logic");
      const availability = answerFormatAvailability(selection);
      setSelected((current) =>
        current?.edit.status === "available" &&
        current.edit.formats.status === "pending" &&
        sameSpan(current.edit.selection, selection)
          ? {
              ...current,
              edit: {
                status: "available",
                anchor: current.edit.anchor,
                selection: current.edit.selection,
                formats: { status: "ready", availability },
              },
            }
          : current,
      );
    })(),
    "chat-selection.format-offer",
  );
};

const LazyAnswerFormatPanel = lazy(async () => ({
  default: (await import("@/features/chat/answer-edit/answer-format-panel"))
    .AnswerFormatPanel,
}));
const LazyAnswerFormattingControls = lazy(async () => ({
  default: (await import("@/features/chat/answer-edit/answer-format-panel"))
    .AnswerFormattingControls,
}));
const AnswerFormatPanel = (props: AnswerFormatPanelProps) => (
  <Suspense fallback={null}>
    <LazyAnswerFormatPanel {...props} />
  </Suspense>
);
const AnswerFormattingControls = (
  props: ComponentProps<typeof EagerAnswerFormattingControls>,
) => (
  <Suspense fallback={null}>
    <LazyAnswerFormattingControls {...props} />
  </Suspense>
);

const UNAVAILABLE_EDIT: SelectedEdit = { status: "unavailable" };

type SelectedEditOptions = {
  mapped: ReturnType<typeof mapAnswerSelection>;
  previous: SelectedEdit | undefined;
};

const selectedEdit = ({
  mapped,
  previous,
}: SelectedEditOptions): SelectedEdit =>
  mapped.status === "available"
    ? {
        ...mapped,
        formats: formatOffer({ selection: mapped.selection, previous }),
      }
    : mapped;

const aiEditDisabledReason = (editsDisabled: boolean) =>
  editsDisabled
    ? "chat.answerEdit.waitForAnswer"
    : "chat.answerEdit.invalidSelection";

const editAnchorOf = (edit: SelectedEdit) =>
  edit.status === "available" ? edit.anchor : null;

/** The Formatting button appears only when at least one format applies. */
const offeredFormatsOf = (edit: SelectedEdit) =>
  edit.status === "available" &&
  edit.formats.status === "ready" &&
  Object.values(edit.formats.availability).some(
    (format) => format.status === "available",
  )
    ? {
        anchor: edit.anchor,
        selection: edit.selection,
        availability: edit.formats.availability,
      }
    : null;

/** The message whose prose `node` sits in. Words in a message's chrome (a
 *  tool or approval card, a step row, a footer) are not the message's own,
 *  so they belong to no message here. */
const messageElementOf = (node: Node | null, root: HTMLElement) => {
  const message =
    chatProseElementOf(node)?.closest(`[${CHAT_MESSAGE_ATTRIBUTE}]`) ?? null;
  return message !== null && root.contains(message) ? message : null;
};

/** The selection's range when both of its ends sit in the prose of messages
 *  of this transcript; anything else (the composer, another pane, a card's
 *  chrome) is not ours. */
const selectedMessageRange = (
  selection: Selection,
  root: HTMLElement,
): Range | null => {
  if (
    selection.isCollapsed ||
    selection.rangeCount === 0 ||
    messageElementOf(selection.anchorNode, root) === null ||
    messageElementOf(selection.focusNode, root) === null
  ) {
    return null;
  }
  return selection.getRangeAt(0);
};

type ChatSelectionToolbarProps = {
  /** The transcript's scroll container: selections outside it are ignored,
   *  and the bar hides once the words scroll out of it. */
  rootRef: RefObject<HTMLElement | null>;
  source: ChatBranchSource;
  messages?: readonly ChatUIMessage[];
  isGenerating?: boolean;
  onAnswerEdited?: ((messageId: string) => Promise<void>) | undefined;
  answerRewriteAvailability: "available" | "anonymized" | "unknown";
};

type AnswerRewriteDisabledReasonOptions = {
  answerRewriteAvailability: ChatSelectionToolbarProps["answerRewriteAvailability"];
  t: (
    key:
      | "chat.answerEdit.rewriteUnavailableAnonymized"
      | "common.loading"
      | "chat.answerEdit.waitForAnswer",
  ) => string;
};

const answerRewriteDisabledReason = ({
  answerRewriteAvailability,
  t,
}: AnswerRewriteDisabledReasonOptions) => {
  if (answerRewriteAvailability === "anonymized") {
    return t("chat.answerEdit.rewriteUnavailableAnonymized");
  }
  if (answerRewriteAvailability === "unknown") {
    return t("common.loading");
  }
  return t("chat.answerEdit.waitForAnswer");
};

/**
 * Floats over words selected in a chat message: ask about them in a new chat
 * in the inspector (the primary action), quote them into this chat's reply,
 * or copy them. A quotation lands in the composer as a chip with the caret
 * after it; nothing is ever sent on the reader's behalf.
 */
export const ChatSelectionToolbar = ({
  rootRef,
  source,
  messages = EMPTY_MESSAGES,
  isGenerating = false,
  onAnswerEdited,
  answerRewriteAvailability,
}: ChatSelectionToolbarProps) => {
  const t = useTranslations();
  const editsDisabled = answerEditIsDisabled(messages, isGenerating);
  const { insertPastedTextIntoThread } = useChatEditorManager();
  const sidePanelChat = useSidePanelChat();
  const [doc, setDoc] = useState<Document | null>(null);
  const [selected, setSelected] = useState<Selected | null>(null);
  const [editing, setEditing] = useState<AnswerEditing | null>(null);
  // Formatting folds behind one button: the bar leads with what a reader does
  // with an answer (ask, quote, copy), and stays short enough not to cover
  // the text around the selection.
  const [formatOpen, setFormatOpen] = useState(false);
  // Where the bar stood when its words went to a new chat: the confirmation
  // stays there, where the reader is looking, after the selection is gone.
  const [confirmAt, setConfirmAt] = useState<SelectionToolbarAnchor | null>(
    null,
  );

  // The bar copies the words selected across this transcript's messages
  // while it offers its actions.
  const selectionCopy = useSelectionCopyControl({
    ownsSelection: (selection, root) =>
      selected !== null &&
      editing === null &&
      selectedMessageRange(selection, root) !== null,
    rootRef,
  });

  const refreshEditedAnswer = async () => {
    if (editing !== null) {
      await onAnswerEdited?.(editing.anchor.messageId);
    }
  };

  const readSelection = useLatestCallback(
    (ownerDoc: Document, reading: ChatSelectionReading) => {
      if (editing !== null) {
        return;
      }
      const root = rootRef.current;
      const selection = ownerDoc.getSelection();
      const range =
        root === null || selection === null
          ? null
          : selectedMessageRange(selection, root);
      const quote =
        range === null || selection === null
          ? ""
          : normalizeChatSelectionText(selection.toString());
      if (range === null || root === null || quote === "") {
        setSelected(null);
        return;
      }
      const anchor = selectionToolbarAnchor({
        range,
        root,
        ...(reading.type === "settled" && reading.pointer !== undefined
          ? { pointer: reading.pointer }
          : {}),
      });
      if (anchor === null) {
        setSelected(null);
        return;
      }
      // Nor may the last confirmation return once this selection goes.
      setConfirmAt(null);
      const messageNode = messageElementOf(range.startContainer, root);
      const message = messages.find(
        (item) => item.id === messageNode?.getAttribute(CHAT_MESSAGE_ATTRIBUTE),
      );
      const edit =
        messageNode !== null &&
        message?.role === "assistant" &&
        message.revision !== undefined &&
        onAnswerEdited !== undefined
          ? selectedEdit({
              mapped: mapAnswerSelection({
                message,
                baseRevision: message.revision,
                messageRoot: messageNode,
                range,
              }),
              previous: selected?.edit,
            })
          : UNAVAILABLE_EDIT;
      setFormatOpen(false);
      setSelected({ ...anchor, quote, edit });
      requestFormatOffer({ edit, reading, setSelected });
    },
  );

  useChatSelectionEvents({ rootRef, readSelection, setDoc, setConfirmAt });

  // Both returns keep the live region in the same slot, so it stays mounted
  // as the bar turns into its confirmation and the change is announced.
  const announcer = <SidePanelChatAnnouncer status={sidePanelChat.status} />;

  if (editing !== null) {
    const cancelEditing = () => {
      setEditing(null);
      setSelected(null);
    };
    return (
      <>
        <SelectionToolbar
          anchorRect={editing.rect}
          boundaryRect={editing.bounds}
          doc={doc}
          key="edit"
        >
          {editing.type === "format" ? (
            <AnswerFormatPanel
              entry={editing.entry}
              selection={editing.selection}
              anchor={editing.anchor}
              threadId={source.threadRef.threadId}
              disabled={editsDisabled}
              onCancel={cancelEditing}
              onAnswerEdited={refreshEditedAnswer}
            />
          ) : (
            <AnswerEditPanel
              key={`${editing.anchor.messageId}:${editing.anchor.baseRevision}:${editing.anchor.start}:${editing.anchor.end}`}
              anchor={editing.anchor}
              threadId={source.threadRef.threadId}
              disabled={
                editsDisabled || answerRewriteAvailability !== "available"
              }
              disabledReason={answerRewriteDisabledReason({
                answerRewriteAvailability,
                t,
              })}
              onCancel={cancelEditing}
              onAnswerEdited={refreshEditedAnswer}
            />
          )}
        </SelectionToolbar>
        {announcer}
      </>
    );
  }

  if (selected === null) {
    const confirming =
      confirmAt !== null &&
      sidePanelChat.status !== SIDE_PANEL_CHAT_STATUS.idle;
    return (
      <>
        {confirming ? (
          <SelectionToolbar
            anchorRect={confirmAt.rect}
            boundaryRect={confirmAt.bounds}
            doc={doc}
            key="confirm"
          >
            <SidePanelChatNote
              className="min-h-7 px-2 py-1"
              status={sidePanelChat.status}
            />
          </SelectionToolbar>
        ) : null}
        {announcer}
      </>
    );
  }

  const quoteChip = () =>
    chatQuoteChip({
      quote: selected.quote,
      quoted: (text) => t("chat.selection.quotedText", { quote: text }),
    });

  // The words are on their way elsewhere; the highlight would only linger
  // over a bar that has nothing left to act on.
  const releaseSelection = () => {
    doc?.getSelection()?.removeAllRanges();
    setSelected(null);
  };

  // Opens at once (nothing to wait on), so it goes straight to confirming.
  const askInNewChat = () => {
    const chip = quoteChip();
    setConfirmAt({ bounds: selected.bounds, rect: selected.rect });
    releaseSelection();
    sidePanelChat.open({
      contextMatterIds: source.contextMatterIds,
      quote: chip,
      workspaceId:
        source.threadRef.scope === "workspace"
          ? source.threadRef.workspaceId
          : undefined,
    });
  };

  const quoteInReply = () => {
    const chip = quoteChip();
    // Released before the insert: the composer takes focus and places its
    // caret after the quote, which clearing the selection would undo.
    releaseSelection();
    insertPastedTextIntoThread(source.threadRef, chip);
  };

  const offeredFormats = offeredFormatsOf(selected.edit);
  const editAnchor = editAnchorOf(selected.edit);

  const actions = chatSelectionActions({
    quote: selected.quote,
    source,
  });

  return (
    <>
      <SelectionToolbar
        anchorExtent={selected.extent}
        anchorRect={selected.rect}
        boundaryRect={selected.bounds}
        ariaLabel={t("chat.selection.toolbarLabel")}
        doc={doc}
        key="actions"
      >
        {/* Wraps rather than run off a narrow screen; on a phone the
            actions go icon-only and keep their labels as accessible names. */}
        <div className="flex flex-wrap items-center gap-1">
          {formatOpen && offeredFormats !== null ? (
            <>
              <Button
                aria-label={t("common.back")}
                onClick={() => setFormatOpen(false)}
                onMouseDown={(event) => event.preventDefault()}
                size="icon-sm"
                variant="ghost"
              >
                <DirectionalIcon icon={ChevronLeftIcon} />
              </Button>
              <AnswerFormattingControls
                availability={offeredFormats.availability}
                disabled={editsDisabled}
                onSelect={(entry) => {
                  setEditing({
                    type: "format",
                    anchor: offeredFormats.anchor,
                    selection: offeredFormats.selection,
                    entry,
                    rect: selected.rect,
                    bounds: selected.bounds,
                  });
                  doc?.getSelection()?.removeAllRanges();
                }}
              />
            </>
          ) : (
            <>
              <ChatSelectionActions
                actions={actions}
                askInNewChat={askInNewChat}
                quoteInReply={quoteInReply}
                copy={selectionCopy}
                copyText={selected.quote}
              />
              {selected.edit.status !== "unavailable" && (
                <>
                  <span aria-hidden className="bg-border mx-0.5 h-4 w-px" />
                  {answerRewriteAvailability === "available" && (
                    <CapabilityAction action={REWRITE_ACTION} surface="control">
                      {(capabilityProps) => (
                        <Button
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => {
                            if (editAnchor === null) {
                              return;
                            }
                            setEditing({
                              type: "ai",
                              anchor: editAnchor,
                              bounds: selected.bounds,
                              rect: selected.rect,
                            });
                            doc?.getSelection()?.removeAllRanges();
                          }}
                          size="sm"
                          variant="ghost"
                          disabled={editsDisabled || editAnchor === null}
                          disabledReason={t(
                            aiEditDisabledReason(editsDisabled),
                          )}
                          {...capabilityProps}
                        >
                          <AiActionIcon className="size-3.5" />
                          <span className={ACTION_LABEL_CLASS}>
                            {t("chat.answerEdit.ask")}
                          </span>
                        </Button>
                      )}
                    </CapabilityAction>
                  )}
                  {offeredFormats !== null && (
                    <Button
                      aria-label={t("chat.answerEdit.formatKind")}
                      disabled={editsDisabled}
                      disabledReason={t("chat.answerEdit.waitForAnswer")}
                      onClick={() => setFormatOpen(true)}
                      onMouseDown={(event) => event.preventDefault()}
                      size="icon-sm"
                      variant="ghost"
                    >
                      <TextIcon />
                    </Button>
                  )}
                </>
              )}
            </>
          )}
        </div>
      </SelectionToolbar>
      {announcer}
    </>
  );
};

type AnswerEditing = SelectionToolbarAnchor &
  (
    | { type: "ai"; anchor: AnswerEditAnchor }
    | {
        type: "format";
        anchor: AnswerEditAnchor;
        selection: AnswerSourceSelection;
        entry: AnswerFormatEntry;
      }
  );

const answerEditIsDisabled = (
  messages: readonly ChatUIMessage[],
  isGenerating: boolean,
) => isGenerating || getAwaitedAssistantMessageId(messages) !== null;
