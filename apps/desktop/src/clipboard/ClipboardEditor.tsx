import {
  forwardRef,
  Fragment,
  memo,
  useCallback,
  useId,
  useRef,
  useState,
} from "react";
import type { ReactNode } from "react";

import { invoke } from "@tauri-apps/api/core";
import { panic, Result } from "better-result";
import { useFormatter, useTranslations } from "use-intl";

import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "@stll/ui/alert-dialog";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import {
  useExternalSyncEffect,
  useLatestCallback,
  useMountEffect,
} from "@stll/ui/effects";
import {
  BoldIcon,
  ItalicIcon,
  ListIcon,
  ListOrderedIcon,
  StrikethroughIcon,
  UnderlineIcon,
} from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { Label } from "@stll/ui/label";
import { ScrollArea } from "@stll/ui/scroll-area";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { Tooltip, TooltipPopup, TooltipTrigger } from "@stll/ui/tooltip";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { subscribeDesktopEvent } from "../shared/desktop-events";
import {
  describeError,
  DESKTOP_TELEMETRY_ERROR_CODES,
  DESKTOP_TELEMETRY_OPERATIONS,
  DESKTOP_TELEMETRY_WINDOWS,
  rejectionReason,
  reportDesktopError,
} from "../telemetry/desktop-telemetry";
import { EMPTY_MARKUP, exportMarkup } from "./clip-markup";
import type { MarkupHistory } from "./clip-markup";
import { useClipTextFocus } from "./clip-text-focus";
import {
  clipboardByteSize,
  clipboardLongClipByteSize,
  clipboardSourceLabel,
  clipboardSourceTitle,
  clipboardUntitledName,
  hasClipboardPrimaryModifier,
  MAX_CLIPBOARD_ITEM_NAME_CHARACTERS,
  refreshClipboardEditorName,
} from "./clipboard-logic";
import type { ClipboardEditorNameDraft } from "./clipboard-logic";
import {
  CLIPBOARD_EDITOR_CLOSE_EVENT,
  CLIPBOARD_EDITOR_SESSION_EVENT,
  CLIPBOARD_HISTORY_CHANGED_EVENT,
  isClipboardEditorContext,
  isClipboardEditorSession,
  isClipboardSettingsSnapshot,
} from "./clipboard-types";
import type {
  ClipboardEditorContext,
  ClipboardEditorSession,
} from "./clipboard-types";
import {
  groupNameError,
  NewGroupRow,
  nextClipboardGroupColor,
} from "./ClipboardGroupFields";
import type { ClipboardGroupDraft } from "./ClipboardGroupFields";
import { ClipboardSourceIcon } from "./ClipboardSourceIcon";
import { ClipImageEditor } from "./ClipImageEditor";
import { useClipsCopyFailed } from "./clips-copy-routing";

type SaveState =
  { type: "idle" } | { type: "saving" } | { message: string; type: "error" };

/** The inline "New group…" panel: closed, or holding the group being created. */
type GroupDraftState =
  { type: "closed" } | (ClipboardGroupDraft & { type: "open" });

/** Picking it in the group select opens the draft instead of choosing a group. */
const NEW_GROUP_OPTION_VALUE = "new-group";

const EDITOR_HEADER_PADDING_CLASS = navigator.userAgent.includes("Macintosh")
  ? "ps-24"
  : "ps-5";

/** `clipboard_get_editor_context`'s rejection when the open clip no longer exists. */
const CLIPBOARD_ITEM_GONE_ERROR = "clipboard item no longer exists";

type EditorState =
  | { type: "loading" }
  | { message: string; type: "error" }
  | {
      context: ClipboardEditorContext;
      groupDraft: GroupDraftState;
      groupId: string | null;
      /** The name field's draft; empty saves the clip unnamed. */
      name: ClipboardEditorNameDraft;
      save: SaveState;
      type: "ready";
    };

/** `asking` about unsaved changes; `next` is the clip opened if they go. */
type ClosingState = { type: "idle" } | { next: string | null; type: "asking" };

const closeEditor = async () => {
  await invoke("clipboard_close_editor");
};

const blankEditor = (
  <main className="clipboard-editor-window bg-background h-dvh" />
);

type FormatCommand =
  | "bold"
  | "italic"
  | "underline"
  | "strikethrough"
  | "bulletedList"
  | "numberedList";

type InlineFormatCommand = Exclude<
  FormatCommand,
  "bulletedList" | "numberedList"
>;

const INLINE_FORMATS = {
  bold: { element: "strong", tags: ["b", "strong"] },
  italic: { element: "em", tags: ["em", "i"] },
  strikethrough: { element: "s", tags: ["s", "strike"] },
  underline: { element: "u", tags: ["u"] },
} as const satisfies Record<
  InlineFormatCommand,
  { element: string; tags: readonly string[] }
>;

const EDITOR_BLOCK_TAGS = new Set([
  "BLOCKQUOTE",
  "DIV",
  "LI",
  "OL",
  "P",
  "PRE",
  "TABLE",
  "TBODY",
  "TFOOT",
  "THEAD",
  "TR",
  "UL",
]);

/** Cells sit side by side: plain text separates them with a tab, rows with a newline. */
const EDITOR_CELL_TAGS = new Set(["TD", "TH"]);

const listItemsFromSelection = (fragment: DocumentFragment) => {
  const items: HTMLLIElement[] = [];
  let item = document.createElement("li");
  const finishItem = (includeEmpty = false) => {
    if (!item.hasChildNodes() && !includeEmpty) {
      return;
    }
    if (!item.hasChildNodes()) {
      item.append(document.createElement("br"));
    }
    items.push(item);
    item = document.createElement("li");
  };
  const appendWithInlineAncestors = (node: Node, ancestors: HTMLElement[]) => {
    let parent: HTMLElement = item;
    for (const ancestor of ancestors) {
      const wrapper = document.createElement(ancestor.localName);
      for (const attribute of Array.from(ancestor.attributes)) {
        wrapper.setAttribute(attribute.name, attribute.value);
      }
      parent.append(wrapper);
      parent = wrapper;
    }
    parent.append(node.cloneNode(true));
  };
  const appendNode = (node: Node, ancestors: HTMLElement[]) => {
    if (node instanceof Text) {
      appendWithInlineAncestors(node, ancestors);
      return;
    }
    if (!(node instanceof HTMLElement)) {
      return;
    }
    if (node instanceof HTMLElement && node.tagName === "BR") {
      finishItem(true);
      return;
    }
    if (EDITOR_BLOCK_TAGS.has(node.tagName)) {
      finishItem();
      for (const child of Array.from(node.childNodes)) {
        appendNode(child, ancestors);
      }
      finishItem();
      return;
    }
    if (!node.hasChildNodes()) {
      appendWithInlineAncestors(node, ancestors);
      return;
    }
    const nestedAncestors = ancestors.concat(node);
    for (const child of Array.from(node.childNodes)) {
      appendNode(child, nestedAncestors);
    }
  };

  for (const node of Array.from(fragment.childNodes)) {
    appendNode(node, []);
  }
  finishItem();
  return items;
};

const shallowCloneElement = (source: HTMLElement) => {
  const clone = document.createElement(source.localName);
  for (const attribute of Array.from(source.attributes)) {
    clone.setAttribute(attribute.name, attribute.value);
  }
  return clone;
};

const isFormatElement = (element: HTMLElement, tags: readonly string[]) =>
  tags.includes(element.localName);

const hasFormatAncestor = (
  node: Node,
  editor: HTMLDivElement,
  tags: readonly string[],
) => {
  let ancestor = node instanceof HTMLElement ? node : node.parentElement;
  while (ancestor && ancestor !== editor) {
    if (isFormatElement(ancestor, tags)) {
      return true;
    }
    ancestor = ancestor.parentElement;
  }
  return false;
};

const rangeSelectsNodeContent = (range: Range, node: Node) => {
  if (!range.intersectsNode(node)) {
    return false;
  }
  if (!(node instanceof Text)) {
    return true;
  }
  const start = node === range.startContainer ? range.startOffset : 0;
  const end = node === range.endContainer ? range.endOffset : node.length;
  return start < end;
};

const selectionIsFormatted = (
  editor: HTMLDivElement,
  range: Range,
  tags: readonly string[],
) => {
  const walker = document.createTreeWalker(editor, NodeFilter.SHOW_ALL);
  let hasSelectedFormattedBreak = false;
  let hasSelectedFormattedText = false;
  let node = walker.nextNode();
  while (node) {
    if (
      node instanceof Text &&
      node.length > 0 &&
      rangeSelectsNodeContent(range, node)
    ) {
      const start = node === range.startContainer ? range.startOffset : 0;
      const end = node === range.endContainer ? range.endOffset : node.length;
      const selectedText = node.data.slice(start, end);
      if (hasFormatAncestor(node, editor, tags)) {
        hasSelectedFormattedText = true;
      } else if (selectedText.trim()) {
        return false;
      }
    }
    if (
      node instanceof HTMLElement &&
      node.tagName === "BR" &&
      rangeSelectsNodeContent(range, node) &&
      hasFormatAncestor(node, editor, tags)
    ) {
      hasSelectedFormattedBreak = true;
    }
    node = walker.nextNode();
  }
  return hasSelectedFormattedText || hasSelectedFormattedBreak;
};

const outermostFormatAncestor = (
  node: Node,
  otherBoundary: Node,
  editor: HTMLDivElement,
  tags: readonly string[],
) => {
  let ancestor = node instanceof HTMLElement ? node : node.parentElement;
  let match: HTMLElement | null = null;
  while (ancestor && ancestor !== editor) {
    if (isFormatElement(ancestor, tags) && ancestor.contains(otherBoundary)) {
      match = ancestor;
    }
    ancestor = ancestor.parentElement;
  }
  return match;
};

const fragmentHasContent = (fragment: DocumentFragment) =>
  Boolean(fragment.textContent) || fragment.querySelector("br") !== null;

const removeFormatFromFragment = (
  fragment: DocumentFragment,
  tags: readonly string[],
) => {
  for (const element of Array.from(fragment.querySelectorAll(tags.join(",")))) {
    const children = fragment.ownerDocument.createDocumentFragment();
    for (const child of Array.from(element.childNodes)) {
      children.append(child);
    }
    element.replaceWith(children);
  }
};

const removeInlineFormat = (
  editor: HTMLDivElement,
  range: Range,
  selection: Selection,
  tags: readonly string[],
) => {
  if (!selectionIsFormatted(editor, range, tags)) {
    return false;
  }

  const formattedAncestor = outermostFormatAncestor(
    range.startContainer,
    range.endContainer,
    editor,
    tags,
  );
  if (!formattedAncestor?.parentNode) {
    const selected = range.extractContents();
    removeFormatFromFragment(selected, tags);
    const selectedNodes = Array.from(selected.childNodes);
    const firstSelectedNode = selectedNodes.at(0);
    const lastSelectedNode = selectedNodes.at(-1);
    if (!firstSelectedNode || !lastSelectedNode) {
      return false;
    }
    range.insertNode(selected);
    selection.removeAllRanges();
    const unformattedRange = document.createRange();
    unformattedRange.setStartBefore(firstSelectedNode);
    unformattedRange.setEndAfter(lastSelectedNode);
    selection.addRange(unformattedRange);
    editor.focus();
    return true;
  }

  const beforeRange = document.createRange();
  beforeRange.selectNodeContents(formattedAncestor);
  beforeRange.setEnd(range.startContainer, range.startOffset);
  const before = beforeRange.cloneContents();

  const afterRange = document.createRange();
  afterRange.selectNodeContents(formattedAncestor);
  afterRange.setStart(range.endContainer, range.endOffset);
  const after = afterRange.cloneContents();

  const selected = range.cloneContents();
  removeFormatFromFragment(selected, tags);

  const sharedAncestors: HTMLElement[] = [];
  let ancestor =
    range.startContainer instanceof HTMLElement
      ? range.startContainer
      : range.startContainer.parentElement;
  while (ancestor && ancestor !== formattedAncestor) {
    if (
      ancestor.contains(range.endContainer) &&
      !isFormatElement(ancestor, tags)
    ) {
      sharedAncestors.push(ancestor);
    }
    ancestor = ancestor.parentElement;
  }

  const unformatted = document.createDocumentFragment();
  let selectedParent: DocumentFragment | HTMLElement = unformatted;
  for (const sharedAncestor of [...sharedAncestors].reverse()) {
    const wrapper = shallowCloneElement(sharedAncestor);
    selectedParent.append(wrapper);
    selectedParent = wrapper;
  }
  selectedParent.append(selected);

  const selectedNodes = Array.from(unformatted.childNodes);
  const firstSelectedNode = selectedNodes.at(0);
  const lastSelectedNode = selectedNodes.at(-1);
  if (!firstSelectedNode || !lastSelectedNode) {
    return false;
  }

  const replacement = document.createDocumentFragment();
  if (fragmentHasContent(before)) {
    const beforeWrapper = shallowCloneElement(formattedAncestor);
    beforeWrapper.append(before);
    replacement.append(beforeWrapper);
  }
  replacement.append(unformatted);
  if (fragmentHasContent(after)) {
    const afterWrapper = shallowCloneElement(formattedAncestor);
    afterWrapper.append(after);
    replacement.append(afterWrapper);
  }

  formattedAncestor.before(replacement);
  formattedAncestor.remove();

  selection.removeAllRanges();
  const unformattedRange = document.createRange();
  unformattedRange.setStartBefore(firstSelectedNode);
  unformattedRange.setEndAfter(lastSelectedNode);
  selection.addRange(unformattedRange);
  editor.focus();
  return true;
};

/** Returns whether the editor content changed. */
const applyFormat = (editor: HTMLDivElement, command: FormatCommand) => {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0) {
    return false;
  }
  const range = selection.getRangeAt(0);
  if (range.collapsed || !editor.contains(range.commonAncestorContainer)) {
    return false;
  }
  if (command === "bulletedList" || command === "numberedList") {
    const formatted = document.createElement(
      command === "bulletedList" ? "ul" : "ol",
    );
    for (const item of listItemsFromSelection(range.extractContents())) {
      formatted.append(item);
    }
    range.insertNode(formatted);
    selection.removeAllRanges();
    const formattedRange = document.createRange();
    formattedRange.selectNodeContents(formatted);
    selection.addRange(formattedRange);
    editor.focus();
    return true;
  }
  const inlineFormat = INLINE_FORMATS[command];
  if (removeInlineFormat(editor, range, selection, inlineFormat.tags)) {
    return true;
  }
  const formatted = document.createElement(inlineFormat.element);
  formatted.append(range.extractContents());
  range.insertNode(formatted);
  selection.removeAllRanges();
  const formattedRange = document.createRange();
  formattedRange.selectNodeContents(formatted);
  selection.addRange(formattedRange);
  editor.focus();
  return true;
};

const editorPlainText = (editor: HTMLDivElement) => {
  const parts: string[] = [];
  const appendLineBreak = () => {
    if (parts.at(-1) !== "\n") {
      parts.push("\n");
    }
  };
  const isBlock = (node: Node) =>
    node instanceof HTMLElement && EDITOR_BLOCK_TAGS.has(node.tagName);
  const isCell = (node: Node) =>
    node instanceof HTMLElement && EDITOR_CELL_TAGS.has(node.tagName);
  const appendSeparator = (child: Node, nextChild: Node | undefined) => {
    if (!nextChild) {
      return;
    }
    if (isCell(child) && isCell(nextChild)) {
      parts.push("\t");
      return;
    }
    if (isBlock(child) || isBlock(nextChild)) {
      appendLineBreak();
    }
  };
  const appendChildren = (node: Node) => {
    const children = Array.from(node.childNodes);
    for (const [index, child] of children.entries()) {
      appendNode(child);
      appendSeparator(child, children.at(index + 1));
    }
  };
  const appendNode = (node: Node) => {
    if (node instanceof Text) {
      parts.push(node.data);
      return;
    }
    if (!(node instanceof HTMLElement)) {
      return;
    }
    if (node.tagName === "BR") {
      parts.push("\n");
      return;
    }
    appendChildren(node);
  };

  appendChildren(editor);
  return parts.join("");
};

type RichTextAreaProps = {
  item: Exclude<ClipboardEditorContext["item"], { type: "image" }>;
  label: string;
  onInput: () => void;
  /** A long clip's preview: shown and selectable, never edited. */
  readOnly?: boolean;
};

const buildPlainTextLines = (plainText: string) => {
  const lines = plainText.split("\n");
  const indexed: { line: string; offset: number }[] = [];
  let offset = 0;
  for (const line of lines) {
    indexed.push({ line, offset });
    offset += line.length + 1;
  }
  return indexed;
};

const RichTextArea = memo(
  forwardRef<HTMLDivElement, RichTextAreaProps>(
    ({ item, label, onInput, readOnly = false }, ref) => {
      const content =
        item.type === "formattedText"
          ? {
              // safe-html: Clipboard HTML was sanitized by Rust before IPC.
              dangerouslySetInnerHTML: { __html: item.html },
            }
          : {
              children: buildPlainTextLines(item.plainText).map(
                ({ line, offset }) => (
                  <Fragment key={offset}>
                    {offset > 0 ? <br /> : null}
                    {line}
                  </Fragment>
                ),
              ),
            };
      return (
        <div
          aria-label={label}
          aria-readonly={readOnly || undefined}
          className="clipboard-rich-editor clipboard-html bg-card ring-border focus:ring-ring min-h-0 flex-1 overflow-y-auto rounded-[22px] p-5 text-sm leading-6 wrap-anywhere tab-4 ring-1 outline-none ring-inset focus:ring-2"
          contentEditable={!readOnly}
          data-clip-text-field={readOnly ? undefined : ""}
          dir="auto"
          onInput={onInput}
          // Outside contenteditable, select-all would take the whole window.
          onKeyDown={
            readOnly
              ? (event) => {
                  if (
                    event.key.toLowerCase() === "a" &&
                    hasClipboardPrimaryModifier({
                      altGraphKey: event.getModifierState("AltGraph"),
                      altKey: event.altKey,
                      ctrlKey: event.ctrlKey,
                      metaKey: event.metaKey,
                    })
                  ) {
                    event.preventDefault();
                    globalThis
                      .getSelection()
                      ?.selectAllChildren(event.currentTarget);
                  }
                }
              : undefined
          }
          ref={ref}
          role="textbox"
          suppressContentEditableWarning
          // Still reachable by keyboard to scroll and select the preview.
          tabIndex={readOnly ? 0 : undefined}
          {...content}
        />
      );
    },
  ),
);

RichTextArea.displayName = "RichTextArea";

type SaveMarkedUpImageOptions = {
  details: {
    groupId: string | null;
    id: string;
    name: { type: "set"; value: string } | { type: "preserve" };
  };
  image: ImageBitmap;
  markup: MarkupHistory;
};

/** The image travels as the raw body; headers carry ASCII only. */
const saveMarkedUpImage = async ({
  details,
  image,
  markup,
}: SaveMarkedUpImageOptions) => {
  const png = await exportMarkup({ image, size: image, steps: markup.steps });
  await invoke("clipboard_save_marked_up_image", png, {
    headers: {
      "x-stella-clip": encodeURIComponent(JSON.stringify(details)),
    },
  });
};

type ClipboardEditorProps = {
  /** No clip is open: the window was prewarmed, or the session ended. */
  onIdle: () => void;
};

/** Keep the name above the tools for text and beside the title for a picture. */
const editorLayout = (picture: boolean, name: ReactNode) =>
  picture
    ? {
        headerName: name,
        bodyName: null,
        headerHeight: "h-12",
        footerHeight: "h-10",
        group: { className: "max-w-44 min-w-0", variant: "text" } as const,
        bodySpacing: "gap-3 pt-2 after:h-0",
      }
    : {
        headerName: null,
        bodyName: name,
        headerHeight: "h-14",
        footerHeight: "",
        group: {
          className: "h-10 w-44 min-w-0 rounded-xl",
          variant: "field",
        } as const,
        bodySpacing: "gap-3 pt-5 after:h-2",
      };

const ClipboardEditor = ({ onIdle }: ClipboardEditorProps) => {
  const t = useTranslations("clipboard");
  const tTranscribe = useTranslations("transcribe");
  const copyFailed = useClipsCopyFailed();
  const nameFieldId = useId();
  const groupFieldId = useId();
  const reportIdle = useLatestCallback(onIdle);
  const restoreCaret = useClipTextFocus();
  // "New group" opens a form that takes focus itself.
  const choseNewGroupRef = useRef(false);
  const returnToGroup = useRef(false);
  const formatter = useFormatter();
  const editorRef = useRef<HTMLDivElement>(null);
  // A session gets one chance to focus the contenteditable. A late mount
  // or a replay of the ref must leave the user's chosen field alone.
  const initialFocusHandled = useRef(false);
  // oxlint-disable-next-line no-manual-memo/no-manual-memo -- load-bearing, without this memo boundary the React Compiler does not cache this value
  const attachEditor = useCallback((node: HTMLDivElement | null) => {
    editorRef.current = node;
    if (node === null || initialFocusHandled.current) {
      return;
    }
    initialFocusHandled.current = true;
    // A launcher outside this editor can still have keyboard focus.
    if (node.closest("main")?.contains(document.activeElement) !== true) {
      node.focus({ preventScroll: true });
    }
  }, []);
  // Text and HTML are regenerated from the DOM on save and never round-trip
  // byte-for-byte, so an untouched editor submits the stored content instead:
  // a group-only save must not read as a content edit.
  const editedRef = useRef(false);
  const [textEdited, setTextEdited] = useState(false);
  const markTextEdited = () => {
    editedRef.current = true;
    setTextEdited(true);
  };
  const [closing, setClosing] = useState<ClosingState>({ type: "idle" });
  const [state, setState] = useState<EditorState>({ type: "loading" });
  const [markup, setMarkup] = useState<MarkupHistory>(EMPTY_MARKUP);
  // A save can come before a mark is drawn, so it reads the marks from here.
  const latestMarkupRef = useRef(markup);
  const changeMarkup = (next: MarkupHistory) => {
    latestMarkupRef.current = next;
    setMarkup(next);
  };
  const imageRef = useRef<ImageBitmap | null>(null);
  // Each session mounts its own editor, all in one window.
  const sessionOpenRef = useRef(true);
  useMountEffect(() => {
    sessionOpenRef.current = true;
    return () => {
      sessionOpenRef.current = false;
    };
  });
  const loadError = t("errorReadHistory");
  const unsaved =
    textEdited ||
    markup.steps.length > 0 ||
    (state.type === "ready" &&
      (state.name.value !== (state.context.item.name ?? "") ||
        state.groupId !== state.context.item.groupId));
  // Native closes (the window's own button, another clip opened) ask this
  // window first while it holds a draft.
  const reportDraft = useLatestCallback((draft: "unsaved" | "clean") => {
    invoke("clipboard_set_editor_draft", { draft }).catch((error: unknown) => {
      reportDesktopError({
        code: DESKTOP_TELEMETRY_ERROR_CODES.invokeFailed,
        detail: describeError(error),
        operation: DESKTOP_TELEMETRY_OPERATIONS.clipboardEditorClose,
        window: DESKTOP_TELEMETRY_WINDOWS.clipboardEditor,
      });
    });
  });
  useExternalSyncEffect(() => {
    reportDraft(unsaved ? "unsaved" : "clean");
  }, [reportDraft, unsaved]);

  const closeNow = () => {
    closeEditor().catch((error: unknown) => {
      reportDesktopError({
        code: DESKTOP_TELEMETRY_ERROR_CODES.invokeFailed,
        detail: describeError(error),
        operation: DESKTOP_TELEMETRY_OPERATIONS.clipboardEditorClose,
        window: DESKTOP_TELEMETRY_WINDOWS.clipboardEditor,
      });
      setState((current) => {
        if (current.type !== "ready") {
          return current;
        }
        return {
          context: current.context,
          groupDraft: current.groupDraft,
          groupId: current.groupId,
          name: current.name,
          save: { message: t("errorUpdateHistory"), type: "error" },
          type: "ready",
        };
      });
    });
  };

  /** Drops this draft for the clip `next`, or closes the window without one. */
  const leaveFor = async (next: string | null) => {
    if (next !== null) {
      // Native code opens no clip over a draft it knows about.
      const opened = await Result.tryPromise(async () => {
        await invoke("clipboard_set_editor_draft", { draft: "clean" });
        await invoke("clipboard_open_editor", { id: next });
      });
      if (Result.isOk(opened)) {
        return;
      }
      reportDesktopError({
        code: DESKTOP_TELEMETRY_ERROR_CODES.invokeFailed,
        detail: describeError(opened.error),
        operation: DESKTOP_TELEMETRY_OPERATIONS.clipboardEditorClose,
        window: DESKTOP_TELEMETRY_WINDOWS.clipboardEditor,
      });
    }
    closeNow();
  };
  const requestClose = useLatestCallback((next: string | null) => {
    // Also while a save or a new group is on its way: either can fail, and
    // neither has stored what was typed yet. A save that succeeds closes the
    // window with its question.
    if (unsaved && state.type === "ready") {
      setClosing({ next, type: "asking" });
      return;
    }
    void leaveFor(next);
  });
  const answerCloseRequest = useLatestCallback(
    ({ payload }: { payload: string | null }) => {
      // Native code closes a page that never answers.
      reportDraft(unsaved ? "unsaved" : "clean");
      requestClose(payload);
    },
  );
  useMountEffect(() =>
    subscribeDesktopEvent({
      event: CLIPBOARD_EDITOR_CLOSE_EVENT,
      handler: answerCloseRequest,
      onError: (rejection) => {
        reportDesktopError({
          code: DESKTOP_TELEMETRY_ERROR_CODES.eventSubscriptionFailed,
          operation: DESKTOP_TELEMETRY_OPERATIONS.clipboardEditorClose,
          ...rejectionReason(rejection),
          window: DESKTOP_TELEMETRY_WINDOWS.clipboardEditor,
        });
      },
    }),
  );

  useExternalSyncEffect(() => {
    let disposed = false;
    // A reload must never take away a draft that is already open: saving says
    // so in place if the clip is gone by then.
    const showLoadError = () => {
      setState((current) =>
        current.type === "ready"
          ? current
          : { message: loadError, type: "error" },
      );
    };
    const loadContext = () => {
      void invoke<unknown>("clipboard_get_editor_context")
        .then((value) => {
          if (disposed) {
            return undefined;
          }
          if (value === null) {
            reportIdle();
            return undefined;
          }
          if (!isClipboardEditorContext(value)) {
            reportDesktopError({
              code: DESKTOP_TELEMETRY_ERROR_CODES.invalidResponse,
              operation: DESKTOP_TELEMETRY_OPERATIONS.clipboardEditorRead,
              window: DESKTOP_TELEMETRY_WINDOWS.clipboardEditor,
            });
            showLoadError();
            return undefined;
          }
          setState((current) => {
            if (current.type !== "ready") {
              return {
                context: value,
                groupDraft: { type: "closed" },
                groupId: value.item.groupId,
                name: { type: "unchanged", value: value.item.name ?? "" },
                save: { type: "idle" },
                type: "ready",
              };
            }
            // History owns untouched names; text and explicit name/group edits
            // stay with this editor until Save.
            return {
              ...current,
              name: refreshClipboardEditorName(current.name, value.item.name),
              context: {
                ...current.context,
                item: { ...current.context.item, name: value.item.name },
                groups: value.groups,
                sourceAppVisual: value.sourceAppVisual,
              },
            };
          });
          return undefined;
        })
        .catch((error: unknown) => {
          if (disposed) {
            return;
          }
          // History pruned or replaced the open clip, which it may do at any time.
          if (error !== CLIPBOARD_ITEM_GONE_ERROR) {
            reportDesktopError({
              code: DESKTOP_TELEMETRY_ERROR_CODES.invokeFailed,
              detail: describeError(error),
              operation: DESKTOP_TELEMETRY_OPERATIONS.clipboardEditorRead,
              window: DESKTOP_TELEMETRY_WINDOWS.clipboardEditor,
            });
          }
          showLoadError();
        });
    };
    loadContext();
    // The source visual can resolve after the editor opened (a favicon fetched
    // in the background); the history event announces it.
    const stopListening = subscribeDesktopEvent({
      event: CLIPBOARD_HISTORY_CHANGED_EVENT,
      handler: loadContext,
      onError: (rejection) => {
        reportDesktopError({
          code: DESKTOP_TELEMETRY_ERROR_CODES.eventSubscriptionFailed,
          operation: DESKTOP_TELEMETRY_OPERATIONS.clipboardEditorRead,
          ...rejectionReason(rejection),
          window: DESKTOP_TELEMETRY_WINDOWS.clipboardEditor,
        });
      },
    });
    return () => {
      disposed = true;
      stopListening();
    };
  }, [loadError, reportIdle]);

  const format = (command: FormatCommand) => {
    const editor = editorRef.current;
    if (editor && applyFormat(editor, command)) {
      markTextEdited();
    }
  };

  const save = () => {
    // The shortcut repeats while held, and each save of markup adds a clip.
    if (state.type !== "ready" || state.save.type === "saving") {
      return;
    }
    const { item } = state.context;
    // An image has no text to edit, and a long clip shows only a preview of
    // its text; each saves its name and group alone.
    let text: { html: string | null; plainText: string } | null = null;
    if (item.type !== "image" && clipboardLongClipByteSize(item) === null) {
      const editor = editorRef.current;
      if (!editor) {
        return;
      }
      const plainText = editedRef.current
        ? editorPlainText(editor)
        : item.plainText;
      if (!plainText.trim()) {
        return;
      }
      let html: string | null =
        item.type === "formattedText" ? item.html : null;
      if (editedRef.current) {
        html = editor.innerHTML;
      }
      text = { html, plainText };
    }
    setState({
      context: state.context,
      groupDraft: state.groupDraft,
      groupId: state.groupId,
      name: state.name,
      save: { type: "saving" },
      type: "ready",
    });
    const name: SaveMarkedUpImageOptions["details"]["name"] =
      state.name.type === "edited"
        ? { type: "set", value: state.name.value }
        : { type: "preserve" };
    const { groupId } = state;
    const image = imageRef.current;
    const latestMarkup = latestMarkupRef.current;
    const saved =
      latestMarkup.steps.length > 0 && image !== null
        ? saveMarkedUpImage({
            details: { groupId, id: item.id, name },
            image,
            markup: latestMarkup,
          })
        : invoke("clipboard_save_editor_item", {
            groupId,
            id: item.id,
            name,
            text,
          });
    const closeSession = async () => {
      // Dismissed while saving, the window may already hold another clip.
      if (sessionOpenRef.current) {
        await closeEditor();
      }
    };
    void saved.then(closeSession).catch((error: unknown) => {
      reportDesktopError({
        code: DESKTOP_TELEMETRY_ERROR_CODES.invokeFailed,
        detail: describeError(error),
        operation: DESKTOP_TELEMETRY_OPERATIONS.clipboardEditorSave,
        window: DESKTOP_TELEMETRY_WINDOWS.clipboardEditor,
      });
      setState({
        context: state.context,
        groupDraft: state.groupDraft,
        groupId: state.groupId,
        name: state.name,
        save: { message: t("errorUpdateHistory"), type: "error" },
        type: "ready",
      });
    });
  };

  /** Back to the text once the group form, which held focus, is gone. */
  const leaveGroupForm = () => {
    const active = document.activeElement;
    if (
      active === null ||
      active === document.body ||
      active.closest("[data-clip-group-form]") !== null
    ) {
      returnToGroup.current = true;
    }
  };

  const setGroupDraft = (groupDraft: GroupDraftState) => {
    // A command in flight owns the state. Clearing `saving` here would re-enable
    // the buttons it guards, and a second create would make a second group.
    if (state.type !== "ready" || state.save.type === "saving") {
      return;
    }
    setState({
      context: state.context,
      groupDraft,
      groupId: state.groupId,
      name: state.name,
      save: { type: "idle" },
      type: "ready",
    });
    if (groupDraft.type === "closed") {
      leaveGroupForm();
    }
  };

  const createGroup = () => {
    if (
      state.type !== "ready" ||
      state.groupDraft.type !== "open" ||
      state.save.type === "saving"
    ) {
      return;
    }
    const { color, name } = state.groupDraft;
    const groupName = name.trim();
    if (!groupName || groupNameError(state.context.groups, groupName)) {
      return;
    }
    const { context, groupId } = state;
    const knownGroupIds = new Set(context.groups.map((group) => group.id));
    setState({
      context,
      groupDraft: state.groupDraft,
      groupId,
      name: state.name,
      save: { type: "saving" },
      type: "ready",
    });
    // The draft stays whatever the user has since made of it: a failure must
    // not restore a name they kept editing, nor reopen a panel they closed.
    const failed = () => {
      setState((current) => {
        if (current.type !== "ready") {
          return current;
        }
        return {
          ...current,
          save: { message: t("errorUpdateHistory"), type: "error" },
        };
      });
    };
    void invoke<unknown>("clipboard_create_group", {
      color,
      // Markup saves as a clip of its own, so the picture under it must not
      // move to the new group; an image is filed by Save alone.
      itemId: context.item.type === "image" ? null : context.item.id,
      name: groupName,
    })
      .then((value) => {
        // The command answers with the clipboard settings; the one group the
        // editor has not seen before is the one just created.
        const groups = isClipboardSettingsSnapshot(value) ? value.groups : null;
        const created = groups?.find((group) => !knownGroupIds.has(group.id));
        if (!groups || !created) {
          reportDesktopError({
            code: DESKTOP_TELEMETRY_ERROR_CODES.invalidResponse,
            operation: DESKTOP_TELEMETRY_OPERATIONS.clipboardHistoryUpdate,
            window: DESKTOP_TELEMETRY_WINDOWS.clipboardEditor,
          });
          failed();
          return undefined;
        }
        // The select follows the new group; the text and name being edited
        // stay as they are.
        setState((current) => {
          if (current.type !== "ready") {
            return current;
          }
          return {
            context: {
              ...current.context,
              groups,
              // The clip itself already moved there; a picture has not.
              item:
                current.context.item.type === "image"
                  ? current.context.item
                  : { ...current.context.item, groupId: created.id },
            },
            groupDraft: { type: "closed" },
            groupId: created.id,
            name: current.name,
            save: { type: "idle" },
            type: "ready",
          };
        });
        leaveGroupForm();
        return undefined;
      })
      .catch((error: unknown) => {
        reportDesktopError({
          code: DESKTOP_TELEMETRY_ERROR_CODES.invokeFailed,
          detail: describeError(error),
          operation: DESKTOP_TELEMETRY_OPERATIONS.clipboardHistoryUpdate,
          window: DESKTOP_TELEMETRY_WINDOWS.clipboardEditor,
        });
        failed();
      });
  };

  const groupEnter = useRef(false);
  const handleKeyDown = useLatestCallback((event: KeyboardEvent) => {
    // The caret can return to the clip before the submission key is released.
    if (event.key === "Enter") {
      if (!event.repeat) {
        groupEnter.current =
          state.type === "ready" && state.groupDraft.type === "open";
      } else if (groupEnter.current) {
        event.preventDefault();
        return;
      }
    }
    // An open question takes every key; the one that answered it is spent.
    if (
      event.isComposing ||
      event.defaultPrevented ||
      closing.type === "asking"
    ) {
      return;
    }
    const groupDraftOpen =
      state.type === "ready" && state.groupDraft.type === "open";
    if (event.key === "Escape") {
      event.preventDefault();
      if (groupDraftOpen) {
        setGroupDraft({ type: "closed" });
        return;
      }
      requestClose(null);
      return;
    }
    const primaryModifier = hasClipboardPrimaryModifier({
      altGraphKey: event.getModifierState("AltGraph"),
      altKey: event.altKey,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
    });
    if (primaryModifier && event.key === "Enter") {
      event.preventDefault();
      if (event.repeat) {
        return;
      }
      if (groupDraftOpen) {
        createGroup();
        return;
      }
      save();
    }
  });

  useMountEffect(() => {
    globalThis.addEventListener("keydown", handleKeyDown);
    return () => globalThis.removeEventListener("keydown", handleKeyDown);
  });

  if (state.type === "loading") {
    return blankEditor;
  }

  if (state.type === "error") {
    return (
      <main className="clipboard-editor-window text-foreground bg-background grid h-dvh place-items-center p-8">
        <p className="text-destructive text-sm">{state.message}</p>
      </main>
    );
  }

  const { item } = state.context;
  const longClipByteSize = clipboardLongClipByteSize(item);
  const longClipNumber =
    longClipByteSize === null ? null : clipboardByteSize(longClipByteSize);
  const longClipSize = longClipNumber
    ? formatter.number(longClipNumber.value, longClipNumber.options)
    : null;
  // While the group is being created the clip is already moving into it: the
  // choice is settled, so nothing that could change or abandon it stays live.
  const groupCreationPending =
    state.groupDraft.type === "open" && state.save.type === "saving";
  const sourceName = item.sourceApp
    ? clipboardSourceLabel(item.sourceApp)
    : null;
  const sourceTitle = item.sourceApp
    ? clipboardSourceTitle(item.sourceApp)
    : undefined;
  const sourceVisual = state.context.sourceAppVisual;
  const toolbarItems = [
    { command: "bold", icon: BoldIcon, label: t("bold") },
    { command: "italic", icon: ItalicIcon, label: t("italic") },
    { command: "underline", icon: UnderlineIcon, label: t("underline") },
    {
      command: "strikethrough",
      icon: StrikethroughIcon,
      label: t("strikethrough"),
    },
    { command: "bulletedList", icon: ListIcon, label: t("bulletedList") },
    {
      command: "numberedList",
      icon: ListOrderedIcon,
      label: t("numberedList"),
    },
  ] as const;

  const layout = editorLayout(
    item.type === "image",
    <div
      className={cn(
        "flex shrink-0 items-center gap-3",
        item.type === "image" && "w-[54%]",
      )}
    >
      <Label className="shrink-0 text-xs font-normal" htmlFor={nameFieldId}>
        <span className="text-muted-foreground">{t("clipName")}</span>
      </Label>
      <Input
        id={nameFieldId}
        className={
          item.type === "image"
            ? "min-w-0 flex-1"
            : "h-10 min-w-0 flex-1 rounded-xl"
        }
        // On a picture, a press beside the name is a press on the picture.
        data-clip-text-field={item.type === "image" ? undefined : ""}
        data-clipboard-editor-name=""
        disabled={state.save.type === "saving"}
        maxLength={MAX_CLIPBOARD_ITEM_NAME_CHARACTERS}
        onChange={(event) => {
          setState({
            context: state.context,
            groupDraft: state.groupDraft,
            groupId: state.groupId,
            name: { type: "edited", value: event.target.value },
            save: state.save,
            type: "ready",
          });
        }}
        onKeyDown={(event) => {
          // A single-line field submits on Enter, as a form would.
          if (
            event.key === "Enter" &&
            !event.nativeEvent.isComposing &&
            !hasClipboardPrimaryModifier({
              altGraphKey: event.getModifierState("AltGraph"),
              altKey: event.altKey,
              ctrlKey: event.ctrlKey,
              metaKey: event.metaKey,
            })
          ) {
            event.preventDefault();
            if (!event.repeat) {
              save();
            }
          }
        }}
        placeholder={clipboardUntitledName(item, {
          dictation: t("dictation"),
          image: t("image"),
          text: t("unnamedClip"),
        })}
        value={state.name.value}
      />
    </div>,
  );
  return (
    <main className="clipboard-editor-window text-foreground bg-background flex h-dvh flex-col overflow-hidden">
      <header
        className={cn(
          "border-border flex shrink-0 items-center gap-3 border-b pe-5",
          layout.headerHeight,
          EDITOR_HEADER_PADDING_CLASS,
        )}
        data-tauri-drag-region
      >
        <div className="min-w-0 flex-1" data-tauri-drag-region>
          <TruncatedText
            className="text-sm font-semibold"
            render={<h1 data-tauri-drag-region>{t("editItem")}</h1>}
            tooltip={t("editItem")}
          />
          {sourceName ? (
            // The source line truncates in the narrow header; the tooltip
            // names the app and page in full.
            <Tooltip>
              <TooltipTrigger
                render={
                  <p
                    className="text-muted-foreground flex min-w-0 items-center gap-1.5 text-xs"
                    data-tauri-drag-region
                  />
                }
              >
                {sourceVisual?.iconDataUrl ? (
                  <ClipboardSourceIcon
                    iconDataUrl={sourceVisual.iconDataUrl}
                    kind={item.sourceApp?.page ? "favicon" : "app"}
                    size="inline"
                  />
                ) : (
                  <span
                    aria-hidden="true"
                    className="bg-muted-foreground/55 size-2 shrink-0 rounded-full"
                    style={{
                      backgroundColor: sourceVisual?.color ?? undefined,
                    }}
                  />
                )}
                <TruncatedText dir="auto" hint={false}>
                  {sourceName}
                </TruncatedText>
              </TooltipTrigger>
              <TooltipPopup>{sourceTitle}</TooltipPopup>
            </Tooltip>
          ) : null}
        </div>
        {layout.headerName}
      </header>

      {/* In a short window the page scrolls, so a form never squeezes the
          picture. */}
      <ScrollArea axis="vertical" className="h-auto min-h-0 flex-1">
        {/* The space below is an item of its own: padding would be lost once
            the content is taller than the window. */}
        <div
          className={cn(
            "flex h-full flex-col px-5 after:shrink-0 after:content-['']",
            layout.bodySpacing,
          )}
        >
          {layout.bodyName}
          {item.type === "image" ? (
            <ClipImageEditor
              disabled={state.save.type === "saving"}
              history={markup}
              item={item}
              key={item.id}
              onChange={changeMarkup}
              onReady={(image) => {
                imageRef.current = image;
              }}
            />
          ) : (
            <>
              {/* A long clip shows a read-only preview: a note, no toolbar. */}
              {longClipSize === null ? (
                <div className="bg-muted flex shrink-0 items-center gap-1 rounded-2xl p-1">
                  {toolbarItems.map(({ command, icon: Icon, label }) => (
                    <Button
                      aria-label={label}
                      className="size-11 rounded-xl"
                      key={command}
                      onClick={() => format(command)}
                      onMouseDown={(event) => event.preventDefault()}
                      size="icon"
                      title={label}
                      type="button"
                      variant="ghost"
                    >
                      <Icon aria-hidden="true" className="size-4" />
                    </Button>
                  ))}
                </div>
              ) : (
                <p className="text-muted-foreground shrink-0 text-xs text-pretty">
                  {t("longClipPreview", { size: longClipSize })}
                </p>
              )}

              <RichTextArea
                item={item}
                key={item.id}
                label={t("clipText")}
                onInput={markTextEdited}
                readOnly={longClipSize !== null}
                ref={attachEditor}
              />
            </>
          )}

          {state.groupDraft.type === "open" ? (
            <NewGroupRow
              color={state.groupDraft.color}
              name={state.groupDraft.name}
              groups={state.context.groups}
              onChange={(fields) => setGroupDraft({ ...fields, type: "open" })}
              onCancel={() => setGroupDraft({ type: "closed" })}
              onCreate={createGroup}
              pending={groupCreationPending}
            />
          ) : (
            <div
              className={cn(
                "flex shrink-0 items-center gap-3",
                layout.footerHeight,
              )}
            >
              <div className="flex min-w-0 flex-1 items-center gap-3">
                <Label
                  className="shrink-0 text-xs font-normal"
                  htmlFor={groupFieldId}
                >
                  <span className="text-muted-foreground">{t("group")}</span>
                </Label>
                <Select
                  onValueChange={(value) => {
                    if (value === NEW_GROUP_OPTION_VALUE) {
                      choseNewGroupRef.current = true;
                      setGroupDraft({
                        color: nextClipboardGroupColor(state.context.groups),
                        name: "",
                        type: "open",
                      });
                      return;
                    }
                    setState({
                      context: state.context,
                      groupDraft: { type: "closed" },
                      groupId: value || null,
                      name: state.name,
                      save: { type: "idle" },
                      type: "ready",
                    });
                  }}
                  value={state.groupId ?? ""}
                >
                  <SelectTrigger
                    {...layout.group}
                    ref={(node) => {
                      if (node && returnToGroup.current) {
                        returnToGroup.current = false;
                        if (
                          !restoreCaret() ||
                          document.activeElement === document.body
                        ) {
                          node.focus();
                        }
                      }
                    }}
                    id={groupFieldId}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup
                    alignItemWithTrigger={false}
                    className="max-h-56"
                    // The keyboard stays on the control it was working; a
                    // press goes back to the text.
                    finalFocus={(closeType) => {
                      if (choseNewGroupRef.current) {
                        choseNewGroupRef.current = false;
                        return false;
                      }
                      return closeType === "keyboard" || !restoreCaret();
                    }}
                    side="top"
                    sideOffset={8}
                  >
                    <SelectItem value="">{t("noGroup")}</SelectItem>
                    {state.context.groups.map((group) => (
                      <SelectItem key={group.id} value={group.id}>
                        <span
                          aria-hidden="true"
                          className="size-2 shrink-0 rounded-full"
                          style={{
                            backgroundColor: group.color,
                          }}
                        />
                        <span dir="auto">{group.name}</span>
                      </SelectItem>
                    ))}
                    <SelectSeparator />
                    <SelectItem
                      disabled={
                        state.context.groups.length >= state.context.groupLimit
                      }
                      value={NEW_GROUP_OPTION_VALUE}
                    >
                      {t("newGroupOption")}
                    </SelectItem>
                  </SelectPopup>
                </Select>
              </div>
              <Button
                onClick={() => requestClose(null)}
                type="button"
                variant="ghost"
              >
                {t("cancel")}
              </Button>
              <Button
                disabled={state.save.type === "saving"}
                disabledReason={t("savingChanges")}
                onClick={save}
                type="button"
              >
                {/* Markup never replaces the picture it was drawn on. */}
                {markup.steps.length > 0 ? t("saveAsNewClip") : t("save")}
              </Button>
            </div>
          )}
          {state.save.type === "error" ? (
            <p className="text-destructive text-xs" role="alert">
              {state.save.message}
            </p>
          ) : null}
          {copyFailed ? (
            <p className="text-destructive text-xs" role="alert">
              {t("errorPaste")}
            </p>
          ) : null}
        </div>
      </ScrollArea>
      <AlertDialog
        onOpenChange={(open) => {
          if (!open) {
            setClosing({ type: "idle" });
          }
        }}
        open={closing.type === "asking"}
      >
        <AlertDialogPopup finalFocus={() => !restoreCaret()}>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("unsavedTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("unsavedDescription")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <DecisionBar
              footer
              destructive={
                <Button
                  onClick={() => {
                    void leaveFor(
                      closing.type === "asking" ? closing.next : null,
                    );
                  }}
                  variant="destructive-ghost"
                >
                  {tTranscribe("history.discardChanges")}
                </Button>
              }
              main={
                <AlertDialogClose render={<Button />}>
                  {t("keepEditing")}
                </AlertDialogClose>
              }
            />
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </main>
  );
};

/**
 * The editor window outlives each edit. Every open session remounts the editor
 * (a fresh draft and state machine), and an idle window renders nothing.
 */
const ClipboardEditorWindow = () => {
  // Session 0 is "whatever is open at mount": a window created for an open
  // reads its clip directly, before any session event could reach it.
  const [session, setSession] = useState<ClipboardEditorSession>({
    session: 0,
    type: "open",
  });

  useMountEffect(() =>
    subscribeDesktopEvent<unknown>({
      event: CLIPBOARD_EDITOR_SESSION_EVENT,
      handler: ({ payload }) => {
        if (!isClipboardEditorSession(payload)) {
          reportDesktopError({
            code: DESKTOP_TELEMETRY_ERROR_CODES.invalidResponse,
            operation: DESKTOP_TELEMETRY_OPERATIONS.clipboardEditorRead,
            window: DESKTOP_TELEMETRY_WINDOWS.clipboardEditor,
          });
          return;
        }
        setSession(payload);
      },
      onError: (rejection) => {
        reportDesktopError({
          code: DESKTOP_TELEMETRY_ERROR_CODES.eventSubscriptionFailed,
          operation: DESKTOP_TELEMETRY_OPERATIONS.clipboardEditorRead,
          ...rejectionReason(rejection),
          window: DESKTOP_TELEMETRY_WINDOWS.clipboardEditor,
        });
      },
    }),
  );

  switch (session.type) {
    case "idle":
      return blankEditor;
    case "open":
      return (
        <ClipboardEditor
          key={session.session}
          onIdle={() => setSession({ type: "idle" })}
        />
      );
    default: {
      session satisfies never;
      return panic(`Unhandled editor session: ${String(session)}`);
    }
  }
};

export default ClipboardEditorWindow;
