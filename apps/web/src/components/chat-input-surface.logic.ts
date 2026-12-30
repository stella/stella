const isEditableTag = (tagName: string): boolean =>
  tagName === "INPUT" || tagName === "TEXTAREA" || tagName === "SELECT";

const isEditableOrDialogTarget = (target: EventTarget | null): boolean => {
  if (!(target instanceof Element)) {
    return false;
  }
  if (isEditableTag(target.tagName)) {
    return true;
  }
  if (target instanceof HTMLElement && target.isContentEditable) {
    return true;
  }
  if (
    target.closest("[contenteditable=''], [contenteditable='true']") !== null
  ) {
    return true;
  }
  return target.closest("[role='dialog'], [role='alertdialog']") !== null;
};

type EscapeStopCheck = {
  readonly key: string;
  readonly repeat: boolean;
  readonly defaultPrevented: boolean;
  readonly isComposing: boolean;
  readonly editorComposing: boolean;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly isGenerating: boolean;
  readonly stopping: boolean;
  readonly hasOnStop: boolean;
};

/**
 * Whether an Escape press inside the chat composer should stop the active turn:
 * only a fresh press after popups/IME did not consume it and without modifier keys.
 */
export const shouldStopTurnOnComposerEscape = ({
  key,
  repeat,
  defaultPrevented,
  isComposing,
  editorComposing,
  metaKey,
  ctrlKey,
  altKey,
  isGenerating,
  stopping,
  hasOnStop,
}: EscapeStopCheck): boolean =>
  key === "Escape" &&
  !repeat &&
  !defaultPrevented &&
  !isComposing &&
  !editorComposing &&
  !metaKey &&
  !ctrlKey &&
  !altKey &&
  isGenerating &&
  !stopping &&
  hasOnStop;

type DocumentPasteEventLike = {
  readonly defaultPrevented: boolean;
  readonly target: EventTarget | null;
  readonly clipboardData: {
    readonly items?: ArrayLike<{ readonly kind: string }> | null;
  } | null;
};

/**
 * Whether a document-level paste carrying files/images should be routed into
 * the blurred chat composer: skips pastes already inside the composer, inside
 * other editable fields or dialogs, or without file items.
 */
export const shouldRouteDocumentFilePaste = (
  event: DocumentPasteEventLike,
  root: HTMLElement | null,
): boolean => {
  if (event.defaultPrevented || root === null) {
    return false;
  }
  if (root.offsetParent === null) {
    return false;
  }
  if (event.target instanceof Node && root.contains(event.target)) {
    return false;
  }
  if (isEditableOrDialogTarget(event.target)) {
    return false;
  }
  const items = event.clipboardData?.items;
  if (items === undefined || items === null) {
    return false;
  }
  return Array.from(items).some((item) => item.kind === "file");
};
