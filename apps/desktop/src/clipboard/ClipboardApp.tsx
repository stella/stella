import {
  Fragment,
  useCallback,
  useDeferredValue,
  useReducer,
  useRef,
  useState,
} from "react";
import type {
  CSSProperties,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
  ReactNode,
  WheelEvent as ReactWheelEvent,
} from "react";
import { flushSync } from "react-dom";

import { attachClosestEdge } from "@atlaskit/pragmatic-drag-and-drop-hitbox/closest-edge/attach-closest-edge";
import { extractClosestEdge } from "@atlaskit/pragmatic-drag-and-drop-hitbox/closest-edge/extract-closest-edge";
import {
  draggable,
  dropTargetForElements,
} from "@atlaskit/pragmatic-drag-and-drop/adapter/element-adapter";
import { preserveOffsetOnSource } from "@atlaskit/pragmatic-drag-and-drop/utils/preserve-offset-on-source";
import { setCustomNativeDragPreview } from "@atlaskit/pragmatic-drag-and-drop/utils/set-custom-native-drag-preview";
import { invoke } from "@tauri-apps/api/core";
import { panic } from "better-result";
import { useFormatter, useLocale, useTranslations } from "use-intl";

import { getUiLocaleDirection, isUiLocale } from "@stll/locales";
import { Temporal } from "@stll/time";
import { Button } from "@stll/ui/button";
import { Checkbox } from "@stll/ui/checkbox";
import { ContextMenu } from "@stll/ui/context-menu";
import {
  Dialog,
  DIALOG_MOBILE_LAYOUT,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogFormState,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import {
  useExternalSyncEffect,
  useLatest,
  useLatestCallback,
  useMountEffect,
} from "@stll/ui/effects";
import { Form } from "@stll/ui/form";
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  BusinessRegistryIcon,
  ChevronsUpDownIcon,
  CircleHelpIcon,
  ClipboardIcon,
  ClockIcon,
  CopyPlusIcon,
  DictateIcon,
  EllipsisVerticalIcon,
  FileAudioIcon,
  FileTextIcon,
  FolderInputIcon,
  FolderPlusIcon,
  ImageIcon,
  KeyboardIcon,
  LinkIcon,
  ListFilterIcon,
  LockKeyholeIcon,
  PauseIcon,
  PencilIcon,
  PlayIcon,
  RotateCcwIcon,
  SearchIcon,
  ShieldAlertIcon,
  SmartphoneIcon,
  TagsIcon,
  Trash2Icon,
  VideoIcon,
  XIcon,
} from "@stll/ui/icons";
import type { LucideIcon } from "@stll/ui/icons";
import { InlineDropIndicator } from "@stll/ui/inline-drop-indicator";
import { InlineRenameInput } from "@stll/ui/inline-rename";
import {
  type InlineDropPosition,
  toInlineDropPosition,
} from "@stll/ui/inline-reorder";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@stll/ui/input-group";
import { Label } from "@stll/ui/label";
import {
  Menu,
  MenuCheckboxItem,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "@stll/ui/menu";
import {
  fadeScrollEdges,
  SCROLL_EDGE_FADE_CLASS,
} from "@stll/ui/scroll-edge-fade";
import { StellaMark } from "@stll/ui/stella-mark";
import { Tooltip, TooltipPopup, TooltipTrigger } from "@stll/ui/tooltip";
import { TruncatedText } from "@stll/ui/truncated-text";
import { typedCharacter } from "@stll/ui/typed-character";
import { cn } from "@stll/ui/utils";

import { RegistrySearch } from "../registry/RegistrySearch";
import type { DesktopConnectionStatus } from "../registry/RegistrySearch";
import { subscribeDesktopEvent } from "../shared/desktop-events";
import type { DisconnectStep } from "../shared/disconnect-step";
import { formatShortcut } from "../shared/shortcut-keys";
import {
  DESKTOP_PLATFORM,
  useClipboardShortcut,
  useKeyboardLayout,
} from "../shared/use-clipboard-shortcut";
import { useDictationAvailability } from "../shared/use-dictation-availability";
import {
  describeError,
  DESKTOP_TELEMETRY_ERROR_CODES,
  DESKTOP_TELEMETRY_OPERATIONS,
  DESKTOP_TELEMETRY_WINDOWS,
  rejectionReason,
  reportDesktopError,
} from "../telemetry/desktop-telemetry";
import {
  CLIPBOARD_CARD_CLASS,
  CLIPBOARD_CARD_GAP,
  CLIPBOARD_CARD_STRIDE,
  CLIPBOARD_CONTROLS_CLASS,
  CLIPBOARD_FRAME_CLASS,
  CLIPBOARD_RAIL_CLASS,
  CLIPBOARD_RAIL_PADDING,
  CLIPBOARD_SEARCH_CLASS,
  CLIPBOARD_STAGE_CLASS,
  CLIPBOARD_TOOLBAR_BUTTON_CLASS,
} from "./clipboard-layout";
import {
  activeClipboardSearchOptionCount,
  adjacentClipboardIndex,
  adjacentClipboardScope,
  CLIPBOARD_GROUP_DRAG_TYPE,
  CLIPBOARD_ITEM_DRAG_TYPE,
  CLIPBOARD_SEARCH_OPTION_KEYS,
  CLIPBOARD_SEARCH_SCOPES,
  clipboardActionItems,
  clipboardByteSize,
  clipboardCardRenderFormat,
  clipboardControlsKeyAction,
  clipboardCursorIndex,
  clipboardDraggedGroupId,
  clipboardDraggedItemId,
  clipboardHeldCursor,
  clipboardItemLink,
  clipboardLongClipByteSize,
  clipboardPastePreview,
  clipboardPointerMoved,
  clipboardRailItems,
  clipboardRailScrollDelta,
  clipboardRailSpacers,
  clipboardRailWheelDelta,
  clipboardRailWindow,
  clipboardScopeKeyAction,
  clipboardSourceIdentity,
  clipboardSourceLabel,
  clipboardSourceTintIndex,
  clipboardSourceTitle,
  clipboardTimelineKeyAction,
  clipboardUntitledName,
  DEFAULT_CLIPBOARD_SEARCH_OPTIONS,
  filterClipboardItems,
  formatClipboardAge,
  hasClipboardPrimaryModifier,
  isClipboardCopyShortcut,
  isClipboardDictation,
  isClipboardNameInput,
  isClipboardSearchConfirm,
  MAX_CLIPBOARD_ITEM_NAME_CHARACTERS,
  NO_CLIPBOARD_PASTE_PREVIEW,
  quickCopyIndex,
  shouldLeaveClipboardSearch,
  shouldReturnToTimelineFromInput,
} from "./clipboard-logic";
import type {
  ClipboardCursor,
  ClipboardPastePreview,
  ClipboardPointerPosition,
  ClipboardSearchOptions,
  ClipboardSearchScope,
} from "./clipboard-logic";
import {
  clipboardDismissalCopy,
  clipboardHistory,
} from "./clipboard-selection";
import {
  CLIPBOARD_RETENTION_LABEL_KEYS,
  clipboardGroupDropIndex,
  clipboardGroupStepIndex,
  clipboardSettingsCommands,
} from "./clipboard-settings";
import type { ClipboardGroupDialogState } from "./clipboard-settings";
import {
  dropClipsPaintReport,
  markClipboardShellCommit,
  markClipboardSnapshotApplied,
  measureClipboardSnapshotRequest,
  reportClipsPainted,
} from "./clipboard-startup-timing";
import {
  CLIPBOARD_HISTORY_CHANGED_EVENT,
  CLIPBOARD_RETENTIONS,
  CLIPBOARD_WINDOW_SESSION_EVENT,
  isClipboardCaptureRevision,
  isClipboardCaptureUpdate,
  isClipboardCopyError,
  isClipboardSnapshot,
  isClipboardWindowSession,
  shortensClipboardRetention,
} from "./clipboard-types";
import type {
  ClipboardCaptureStatus,
  ClipboardCaptureUpdate,
  ClipboardCopyErrorKind,
  ClipboardCopyFormat,
  ClipboardGroup,
  ClipboardGroupColor,
  ClipboardItem,
  ClipboardRetention,
  ClipboardSettingsSnapshot,
  ClipboardSnapshot,
  ClipboardSourceAppExclusion,
  ClipboardSourceAppVisual,
  ClipboardWindowSession,
} from "./clipboard-types";
import { ClipboardCardPreview } from "./ClipboardCardPreview";
import {
  ClipboardGroupDialogBody,
  useClipboardGroupDialogFrame,
} from "./ClipboardGroupDialog";
import { NewGroupRow, nextClipboardGroupColor } from "./ClipboardGroupFields";
import type { ClipboardImagePreviewStatus } from "./ClipboardImagePreview";
import { ClipboardPinDialog, type PinAction } from "./ClipboardPinDialog";
import {
  ClipboardRailDivider,
  clipboardRailDivider,
} from "./ClipboardRailDivider";
import { ClipboardSourceIcon } from "./ClipboardSourceIcon";
import { ClipboardRailOutline } from "./ClipboardWindowOutline";
import { useClipsCopyFailed } from "./clips-copy-routing";
import { useRailViewport } from "./use-rail-viewport";

const STELLA_WEB_APP_URL = "https://my.stll.app";
const CLIPBOARD_CARD_SELECTOR = "[data-clipboard-id]";
// Which step of a copy failed decides what the user is told: only a `copy`
// failure means the clip never reached the system clipboard.
const COPY_FAILURE_FEEDBACK = {
  copy: {
    messageKey: "errorPaste",
    operation: DESKTOP_TELEMETRY_OPERATIONS.clipboardCopy,
  },
  hide: {
    messageKey: "errorUpdateHistory",
    operation: DESKTOP_TELEMETRY_OPERATIONS.clipboardWindowHide,
  },
  history: {
    messageKey: "errorUpdateHistory",
    operation: DESKTOP_TELEMETRY_OPERATIONS.clipboardHistoryUpdate,
  },
} as const satisfies Record<
  ClipboardCopyErrorKind,
  {
    messageKey: "errorPaste" | "errorUpdateHistory";
    operation: (typeof DESKTOP_TELEMETRY_OPERATIONS)[keyof typeof DESKTOP_TELEMETRY_OPERATIONS];
  }
>;
const CLIPBOARD_RAIL_OVERSCAN = 3;
const CLIPBOARD_GROUP_DROP_SELECTOR = "[data-clipboard-group-id]";
const CLIPBOARD_NO_GROUP_DROP_ID = "__no_group__";

// The search field shows which scope it searches; the up/down glyph beside
// the icon is the affordance for the arrow keys that switch it.
const CLIPBOARD_SCOPE_PRESENTATION = {
  clips: {
    icon: ClipboardIcon,
    label: "clips",
    placeholder: "searchPlaceholder",
    searchLabel: "search",
  },
  registry: {
    icon: BusinessRegistryIcon,
    label: "externalRegistry",
    placeholder: "registrySearchPlaceholder",
    searchLabel: "registrySearch",
  },
} as const satisfies Record<
  ClipboardSearchScope,
  {
    icon: LucideIcon;
    label: "clips" | "externalRegistry";
    placeholder: "searchPlaceholder" | "registrySearchPlaceholder";
    searchLabel: "search" | "registrySearch";
  }
>;
const SEARCH_OPTION_LABELS = {
  exactPhrase: "searchOptionExactPhrase",
  matchCase: "searchOptionMatchCase",
  matchDiacritics: "searchOptionMatchDiacritics",
  wholeWords: "searchOptionWholeWords",
} as const satisfies Record<keyof ClipboardSearchOptions, string>;
const PRIMARY_MODIFIER_LABEL = navigator.userAgent.includes("Mac")
  ? "⌘"
  : "Ctrl+";
const IMAGE_CLIPBOARD_CAPTURE_SUPPORTED =
  !navigator.userAgent.includes("Linux");

const EMPTY_SNAPSHOT = {
  revision: 0,
  captureStatus: "active",
  // Native owns the limit; fail closed until the first runtime snapshot.
  groupLimit: 0,
  groups: [],
  items: [],
  persistence: { status: "initializing" },
  retention: "month",
  screenCapture: "hidden",
  sourceAppExclusionLimit: 0,
  sourceAppExclusions: [],
  sourceAppVisuals: [],
  welcomeStatus: "initializing",
} satisfies ClipboardSnapshot;

type ClipboardAppError = {
  message: string;
  source: "operation" | "read";
};

const focusTimeline = (node: HTMLDivElement | null) => {
  if (node && document.activeElement === document.body) {
    node.focus();
  }
};

/**
 * The shared input carries `dir="auto"` once it holds text, so only the
 * computed style says which side of the field its caret offsets sit on; the
 * rails inherit the document direction the same way.
 */
const clipboardElementDirection = (element: HTMLElement) =>
  getComputedStyle(element).direction === "rtl" ? "rtl" : "ltr";

/** Mouse-wheel motion on a rail that only scrolls horizontally. */
const handleRailWheel = (event: ReactWheelEvent<HTMLElement>) => {
  const rail = event.currentTarget;
  const left = clipboardRailWheelDelta({
    deltaMode: event.deltaMode,
    deltaX: event.deltaX,
    deltaY: event.deltaY,
    direction: clipboardElementDirection(rail),
    pageWidth: rail.clientWidth,
  });
  if (left === 0) {
    return;
  }
  rail.scrollBy({ behavior: "auto", left });
};

type CardRevealOptions = {
  rail: HTMLDivElement | null;
  id: string;
  /** Move keyboard focus onto the card, or only scroll it into the rail. */
  focus: boolean;
};

const revealCard = ({ rail, id, focus }: CardRevealOptions) => {
  if (!rail) {
    return;
  }
  const card = rail.querySelector<HTMLElement>(
    `[data-clipboard-id="${CSS.escape(id)}"]`,
  );
  if (!card) {
    return;
  }
  if (focus) {
    card
      .querySelector<HTMLElement>("[data-clipboard-card-trigger]")
      ?.focus({ preventScroll: true });
  }

  const railBounds = rail.getBoundingClientRect();
  const cardBounds = card.getBoundingClientRect();
  const left = clipboardRailScrollDelta({
    cardEnd: cardBounds.right,
    cardStart: cardBounds.left,
    viewportEnd: railBounds.right - CLIPBOARD_RAIL_PADDING,
    viewportStart: railBounds.left + CLIPBOARD_RAIL_PADDING,
  });
  if (left === 0) {
    return;
  }
  rail.scrollBy({
    behavior: "auto",
    left,
  });
};

type ClipboardOpenMenuOptions = {
  anchor: "button" | "pointer";
  event: ReactMouseEvent<HTMLElement>;
  item: ClipboardItem;
  index: number;
};

type ClipboardCardProps = {
  active: boolean;
  selected: boolean;
  onToggleSelection: (id: string) => void;
  ageReferenceTime: number;
  dragging: boolean;
  groupColor: ClipboardGroupColor | null;
  groupName: string | null;
  index: number;
  item: ClipboardItem;
  menuOpen: boolean;
  onOpenMenu: (options: ClipboardOpenMenuOptions) => void;
  onCopy: (item: ClipboardItem, format?: ClipboardCopyFormat) => void;
  onRename: (id: string, name: string) => void;
  onSelect: (index: number) => void;
  /** The preview held by this card's context menu. */
  pastePreview: ClipboardPastePreview;
  query: string;
  searchOptions: ClipboardSearchOptions;
  sourceVisual: ClipboardSourceAppVisual | null;
};

type ClipboardCardStyle = CSSProperties & {
  "--clipboard-source-accent"?: string;
};

type ClipboardGroupStyle = CSSProperties & {
  "--clipboard-group-accent"?: string;
  "--clipboard-window-tint"?: string;
};

type ClipboardCardFooterMetadataProps = {
  active: boolean;
  characterCount: number | null;
  copiedAt: string;
  copiedAtLabel: string;
  editingName: boolean;
  imagePreviewStatus: ClipboardImagePreviewStatus;
  index: number;
  itemType: ClipboardItem["type"];
  /** A long clip's whole size; its character count would be the preview's. */
  longClipByteSize: number | null;
  onRetryImagePreview: () => void;
  relativeTime: string;
};

const ClipboardCardFooterMetadata = ({
  active,
  characterCount,
  copiedAt,
  copiedAtLabel,
  editingName,
  imagePreviewStatus,
  index,
  itemType,
  longClipByteSize,
  onRetryImagePreview,
  relativeTime,
}: ClipboardCardFooterMetadataProps) => {
  const t = useTranslations("clipboard");
  const format = useFormatter();
  if (editingName) {
    return null;
  }
  const longClipNumber =
    longClipByteSize === null ? null : clipboardByteSize(longClipByteSize);
  const longClipSize = longClipNumber
    ? format.number(longClipNumber.value, longClipNumber.options)
    : null;
  // An active card shows a long clip's size, else its character count: the
  // count of a long clip would be its preview's.
  let count: { label: string; value: string } | null = null;
  if (active && longClipSize !== null) {
    count = {
      label: t("longClip", { size: longClipSize }),
      value: longClipSize,
    };
  } else if (active && characterCount !== null) {
    count = {
      label: t("characterCount", { count: characterCount }),
      value: format.number(characterCount),
    };
  }
  // Each reads as a bare number or a relative time; the tooltip spells out
  // what it counts.
  const itemMetadata = count ? (
    <Tooltip>
      <TooltipTrigger
        render={
          <span className="text-muted-foreground flex shrink-0 items-center gap-0.5 text-xs tabular-nums" />
        }
      >
        <span aria-hidden="true">{count.value}</span>
        <span className="sr-only">{count.label}</span>
      </TooltipTrigger>
      <TooltipPopup>{count.label}</TooltipPopup>
    </Tooltip>
  ) : (
    <Tooltip>
      <TooltipTrigger
        render={
          <time
            className="text-muted-foreground shrink-0 text-xs tabular-nums"
            dateTime={copiedAt}
          />
        }
      >
        <span aria-hidden="true">{relativeTime}</span>
        <span className="sr-only">{copiedAtLabel}</span>
      </TooltipTrigger>
      <TooltipPopup>{copiedAtLabel}</TooltipPopup>
    </Tooltip>
  );

  return (
    <>
      {itemMetadata}
      {itemType === "image" && imagePreviewStatus === "error" ? (
        <Button
          aria-label={t("retryImagePreview")}
          className="size-11 shrink-0 rounded-full"
          onClick={onRetryImagePreview}
          size="icon"
          title={t("retryImagePreview")}
          type="button"
          variant="ghost"
        >
          <RotateCcwIcon aria-hidden="true" className="size-4" />
        </Button>
      ) : null}
      {index < 9 ? (
        <kbd className="bg-muted text-muted-foreground text-3xs shrink-0 rounded-md px-1.5 py-0.5 font-mono tabular-nums">
          {PRIMARY_MODIFIER_LABEL}
          {index + 1}
        </kbd>
      ) : null}
    </>
  );
};

type ClipboardFormatShortcutsProps = {
  onClearPreview: () => void;
  onCopy: (format: ClipboardCopyFormat) => void;
  onPreview: (format: ClipboardCopyFormat) => void;
};

/** One paste format: a small pill that tints while pointed at. */
const FORMAT_SHORTCUT_CLASS =
  "hover:bg-muted flex items-center gap-1 rounded-md px-1 py-0.5 whitespace-nowrap";

/** The active formatted card's paste format row; highlighting a format previews it. */
const ClipboardFormatShortcuts = ({
  onClearPreview,
  onCopy,
  onPreview,
}: ClipboardFormatShortcutsProps) => {
  const t = useTranslations("clipboard");
  return (
    <div
      className="bg-background/90 text-muted-foreground ring-foreground/8 text-3xs absolute inset-x-3 bottom-15 flex flex-wrap items-center justify-center gap-x-1.5 gap-y-0.5 rounded-lg p-1 leading-4 shadow-sm ring-1 backdrop-blur-md"
      data-clipboard-format-shortcuts=""
    >
      <Button
        onClick={() => onCopy("original")}
        onFocus={() => onPreview("original")}
        onPointerEnter={() => onPreview("original")}
        variant="plain"
      >
        <span className={FORMAT_SHORTCUT_CLASS}>
          <kbd className="font-mono">↵</kbd>
          {t("originalFormatting")}
        </span>
      </Button>
      <span aria-hidden="true">·</span>
      <Button
        onBlur={onClearPreview}
        onClick={() => onCopy("plainText")}
        onFocus={() => onPreview("plainText")}
        onPointerEnter={() => onPreview("plainText")}
        onPointerLeave={onClearPreview}
        variant="plain"
      >
        <span className={FORMAT_SHORTCUT_CLASS}>
          <kbd className="font-mono">⇧↵</kbd>
          {t("plainText")}
        </span>
      </Button>
    </div>
  );
};

/** A clip's name in its card footer; activating it starts the rename. */
const ClipboardCardName = ({
  name,
  onEdit,
  onFocus,
  untitledName,
}: {
  name: string | null | undefined;
  onEdit: () => void;
  onFocus: () => void;
  untitledName: string;
}) => {
  const t = useTranslations("clipboard");
  return (
    <Button
      className="min-w-0 flex-1"
      onClick={onEdit}
      onFocus={onFocus}
      title={t("editItem")}
      tooltip={t("editItem")}
      variant="plain"
    >
      <span
        className={cn(
          "flex min-w-0 items-center gap-1.5 text-sm font-semibold",
          name ? "text-foreground" : "text-muted-foreground",
        )}
      >
        <TruncatedText dir="auto">{name ?? untitledName}</TruncatedText>
        <PencilIcon
          aria-hidden="true"
          className="size-3 shrink-0 opacity-0 transition-opacity group-focus-within:opacity-60 group-hover:opacity-60"
        />
      </span>
    </Button>
  );
};

/** The icon of what a clip holds, when no group or source app marks it. */
const ClipboardKindIcon = ({ item }: { item: ClipboardItem }) => {
  const className = "text-muted-foreground size-6";
  // A dictation reads as one even when its text is a link.
  if (isClipboardDictation(item)) {
    return <DictateIcon aria-hidden="true" className={className} />;
  }
  if (clipboardItemLink(item)) {
    return <LinkIcon aria-hidden="true" className={className} />;
  }
  if (item.type === "image") {
    return <ImageIcon aria-hidden="true" className={className} />;
  }
  return <FileTextIcon aria-hidden="true" className={className} />;
};

const DELETE_ITEM_COMMAND = "clipboard_delete_item";
const RESTORE_DELETED_ITEM_COMMAND = "clipboard_restore_deleted_item";
const CLEAR_HISTORY_COMMAND = "clipboard_clear_history";
/** After these the clip deleted last cannot be put back (again). */
/** The native answer to a deletion says whether the clip can come back. */
const isUndoableDeletion = (value: object) =>
  "undo" in value && value.undo === "available";

const ENDS_UNDO_COMMANDS = new Set([
  CLEAR_HISTORY_COMMAND,
  RESTORE_DELETED_ITEM_COMMAND,
]);

/**
 * The clips list with nothing to show: placeholders until history first
 * loads (history is empty until then), otherwise what is empty and, for a
 * search, a way to search the registries instead. `title` is null for the
 * whole history, which then says what gets kept.
 */
const ClipsEmptyState = ({
  filterQuery,
  loading,
  onSearchRegistries,
  title,
}: {
  filterQuery: string;
  loading: boolean;
  onSearchRegistries: () => void;
  title: string | null;
}) => {
  const t = useTranslations("clipboard");
  if (loading) {
    return (
      <ClipboardRailOutline
        aria-busy="true"
        aria-label={t("loadingClips")}
        data-clipboard-loading=""
        role="status"
      />
    );
  }
  return (
    <div className="text-foreground absolute inset-0 flex flex-col items-center justify-center gap-3 px-6 text-center">
      <span className="bg-foreground/6 text-foreground-ghost grid size-11 place-items-center rounded-2xl shadow-sm/5">
        {filterQuery ? (
          <SearchIcon aria-hidden="true" className="size-5" />
        ) : (
          <ClipboardIcon aria-hidden="true" className="size-5" />
        )}
      </span>
      <p className="text-foreground/82 max-w-sm text-sm font-medium text-balance">
        {title ??
          t(
            IMAGE_CLIPBOARD_CAPTURE_SUPPORTED
              ? "emptyDescription"
              : "emptyDescriptionTextOnly",
          )}
      </p>
      {filterQuery ? (
        <Button
          className="h-auto min-h-11 max-w-sm rounded-xl px-4 py-2 text-wrap"
          onClick={onSearchRegistries}
        >
          <BusinessRegistryIcon aria-hidden="true" className="size-4" />
          <span className="min-w-0 wrap-break-word">
            {t("noResultsSearchRegistries", { query: filterQuery })}
          </span>
        </Button>
      ) : null}
    </div>
  );
};

const ClipboardCard = ({
  active,
  selected,
  onToggleSelection,
  ageReferenceTime,
  dragging,
  groupColor,
  groupName,
  index,
  item,
  menuOpen,
  onOpenMenu,
  onCopy,
  onRename,
  onSelect,
  pastePreview,
  query,
  searchOptions,
  sourceVisual,
}: ClipboardCardProps) => {
  const t = useTranslations("clipboard");
  const format = useFormatter();
  const [editingName, setEditingName] = useState(false);
  const [imagePreviewStatus, setImagePreviewStatus] =
    useState<ClipboardImagePreviewStatus>("loading");
  const [imagePreviewRetryToken, setImagePreviewRetryToken] = useState(0);
  const [nameDraft, setNameDraft] = useState(item.name ?? "");
  const formatShortcutsVisible =
    active && !editingName && item.type === "formattedText";
  const [prevShortcutsVisible, setPrevShortcutsVisible] = useState(
    formatShortcutsVisible,
  );
  const [shortcutPastePreview, setShortcutPastePreview] =
    useState<ClipboardPastePreview>(NO_CLIPBOARD_PASTE_PREVIEW);
  // The shortcut row unmounts without a pointer leave or blur when the card
  // stops being active, so its preview must not outlive the row.
  if (prevShortcutsVisible !== formatShortcutsVisible) {
    setPrevShortcutsVisible(formatShortcutsVisible);
    setShortcutPastePreview(NO_CLIPBOARD_PASTE_PREVIEW);
  }
  const renderFormat = clipboardCardRenderFormat(item, [
    pastePreview,
    shortcutPastePreview,
  ]);
  const previewShortcutFormat = (copyFormat: ClipboardCopyFormat) =>
    setShortcutPastePreview(clipboardPastePreview(item, copyFormat));
  const clearShortcutPreview = () =>
    setShortcutPastePreview(NO_CLIPBOARD_PASTE_PREVIEW);
  const age = formatClipboardAge(item.copiedAt, ageReferenceTime);
  const formattedAge = format.number(age.value, {
    style: "unit",
    unit: age.unit,
    unitDisplay: "narrow",
  });
  const relativeTime =
    age.type === "lessThan" ? `<${formattedAge}` : formattedAge;
  // Code points, the count a reader would get from the text itself.
  const characterCount =
    item.type === "image" ? null : Array.from(item.plainText).length;
  const copiedAtLabel = format.dateTime(
    Temporal.Instant.from(item.copiedAt).epochMilliseconds,
    {
      dateStyle: "full",
      timeStyle: "medium",
    },
  );
  const sourceLabel = item.sourceApp
    ? clipboardSourceLabel(item.sourceApp)
    : null;
  const sourceTitle = item.sourceApp
    ? clipboardSourceTitle(item.sourceApp)
    : null;
  const sourceTintIndex = clipboardSourceTintIndex(
    item.sourceApp ? clipboardSourceIdentity(item.sourceApp) : null,
  );
  const accent = groupColor ?? sourceVisual?.color;
  const sourceStyle: ClipboardCardStyle | undefined = accent
    ? { "--clipboard-source-accent": accent }
    : undefined;
  const link = clipboardItemLink(item);
  const untitledName = clipboardUntitledName(item, {
    dictation: t("dictation"),
    image: t("image"),
    text: t("unnamedClip"),
  });
  const dictation = isClipboardDictation(item);
  let metadataIcon: ReactNode = <ClipboardKindIcon item={item} />;
  if (groupName) {
    metadataIcon = (
      <TagsIcon aria-hidden="true" className="text-muted-foreground size-6" />
    );
  }
  if (sourceLabel) {
    metadataIcon = sourceVisual?.iconDataUrl ? (
      <ClipboardSourceIcon
        iconDataUrl={sourceVisual.iconDataUrl}
        kind={item.sourceApp?.page ? "favicon" : "app"}
        size="card"
      />
    ) : (
      <span
        aria-hidden="true"
        className="clipboard-source-dot size-3 shrink-0 rounded-full"
      />
    );
  }
  let metadataTitle = t("plainText");
  if (item.type === "formattedText") {
    metadataTitle = t("formattedText");
  }
  if (item.type === "image") {
    metadataTitle = t("image");
  }
  if (link) {
    metadataTitle = t("link");
  }
  if (dictation) {
    metadataTitle = t("dictation");
  }

  const beginNameEdit = () => {
    setNameDraft(item.name ?? "");
    setEditingName(true);
    onSelect(index);
  };

  const finishNameEdit = () => {
    setEditingName(false);
    const nextName = nameDraft.trim();
    if (nextName !== (item.name ?? "")) {
      onRename(item.id, nextName);
    }
  };

  return (
    <article
      aria-current={active ? "true" : undefined}
      className={cn(
        CLIPBOARD_CARD_CLASS,
        "clipboard-card group relative flex flex-col overflow-hidden",
        "motion-safe:transition-opacity motion-safe:duration-150",
        active ? "opacity-100" : "opacity-86 hover:opacity-100",
      )}
      data-selected={selected ? "" : undefined}
      data-clipboard-id={item.id}
      data-clipboard-render-format={renderFormat}
      data-clipboard-index={index}
      data-dragging={dragging ? "" : undefined}
      data-source-tint={sourceTintIndex ?? undefined}
      role="listitem"
      style={sourceStyle}
    >
      <Button
        aria-label={t(item.type === "image" ? "copyImage" : "copyItem", {
          number: index + 1,
        })}
        className="flex min-h-0 flex-1 flex-col self-stretch"
        // Focus makes the card active, and its blue border then shows it.
        focusRing="container"
        data-clipboard-card-trigger=""
        aria-pressed={selected}
        onClick={(event) => {
          if (
            hasClipboardPrimaryModifier({
              altKey: event.altKey,
              altGraphKey: event.getModifierState("AltGraph"),
              ctrlKey: event.ctrlKey,
              metaKey: event.metaKey,
            })
          ) {
            onToggleSelection(item.id);
            return;
          }
          onCopy(item, "original");
        }}
        aria-keyshortcuts="Space"
        onKeyDown={(event) => {
          if (event.key !== " " || event.nativeEvent.isComposing) {
            return;
          }
          event.preventDefault();
          if (!event.repeat) {
            onToggleSelection(item.id);
          }
        }}
        onContextMenu={(event) =>
          onOpenMenu({ anchor: "pointer", event, item, index })
        }
        onFocus={() => onSelect(index)}
        variant="plain"
      >
        <div className="relative min-h-0 flex-1 self-stretch overflow-hidden p-5">
          {renderFormat === "plainText" ? (
            <span
              className="text-muted-foreground text-3xs mb-2 flex items-center gap-1 leading-4 font-medium"
              data-clipboard-paste-preview-label=""
            >
              <FileTextIcon aria-hidden="true" className="size-3 shrink-0" />
              {t("plainTextPreview")}
            </span>
          ) : null}
          <ClipboardCardPreview
            format={renderFormat}
            imagePreviewRetryToken={imagePreviewRetryToken}
            item={item}
            onImagePreviewStatusChange={setImagePreviewStatus}
            query={query}
            searchOptions={searchOptions}
          />
        </div>
      </Button>

      {formatShortcutsVisible ? (
        <ClipboardFormatShortcuts
          onClearPreview={clearShortcutPreview}
          onCopy={(copyFormat) => onCopy(item, copyFormat)}
          onPreview={previewShortcutFormat}
        />
      ) : null}

      <Button
        aria-expanded={menuOpen}
        aria-haspopup="menu"
        aria-label={t("moreItemActions", { number: index + 1 })}
        className={cn(
          "bg-background/90 text-muted-foreground hover:text-foreground focus-visible:ring-ring absolute end-2 top-2 flex size-6 items-center justify-center rounded-md opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:ring-2 focus-visible:outline-none motion-safe:transition-opacity motion-safe:duration-150 pointer-coarse:opacity-100",
          (active || menuOpen) && "opacity-100",
        )}
        data-clipboard-more-trigger=""
        onClick={(event) =>
          onOpenMenu({ anchor: "button", event, item, index })
        }
        onFocus={() => onSelect(index)}
        size="icon-xs"
        tooltip={t("moreItemActions", { number: index + 1 })}
        type="button"
        variant="ghost"
      >
        <EllipsisVerticalIcon aria-hidden="true" className="size-3.5" />
      </Button>

      <footer className="clipboard-card-footer flex h-12 shrink-0 items-center gap-3 px-4">
        {/* The glyph alone stands for the source app, group or kind; the
            tooltip names it. It stays while renaming so the name keeps its
            place. */}
        <Tooltip>
          <TooltipTrigger
            render={<span className="relative flex shrink-0 items-center" />}
          >
            {metadataIcon}
          </TooltipTrigger>
          <TooltipPopup>
            {sourceTitle ?? groupName ?? metadataTitle}
          </TooltipPopup>
        </Tooltip>
        {editingName ? (
          <InlineRenameInput
            aria-label={t("editItem")}
            // No padding or fixed height: the field's text starts where the
            // name's did; its focus outline draws the box.
            className="min-w-0 flex-1 text-sm font-semibold"
            data-clipboard-name-input=""
            fill
            maxLength={MAX_CLIPBOARD_ITEM_NAME_CHARACTERS}
            onCancel={() => {
              setEditingName(false);
              setNameDraft(item.name ?? "");
            }}
            onCommit={finishNameEdit}
            onFocus={() => onSelect(index)}
            onValueChange={setNameDraft}
            value={nameDraft}
          />
        ) : (
          <ClipboardCardName
            name={item.name}
            onEdit={beginNameEdit}
            onFocus={() => onSelect(index)}
            untitledName={untitledName}
          />
        )}
        <ClipboardCardFooterMetadata
          active={active}
          characterCount={characterCount}
          copiedAt={item.copiedAt}
          copiedAtLabel={copiedAtLabel}
          editingName={editingName}
          imagePreviewStatus={imagePreviewStatus}
          index={index}
          itemType={item.type}
          longClipByteSize={clipboardLongClipByteSize(item)}
          onRetryImagePreview={() => {
            setImagePreviewStatus("loading");
            setImagePreviewRetryToken((token) => token + 1);
          }}
          relativeTime={relativeTime}
        />
      </footer>
    </article>
  );
};

type ClipboardDialogState =
  | { type: "closed" }
  | { type: "clearHistory" }
  | { type: "shortenRetention"; retention: ClipboardRetention }
  | { type: "disconnectAccount"; step: Exclude<DisconnectStep, "idle"> }
  | PinAction
  | ClipboardGroupDialogState;

type DialogShellProps = {
  children: ReactNode;
  dirty?: boolean;
  destructive?: boolean;
  onClose: () => void;
  onSubmit: () => void;
  submitDisabled?: boolean;
  submitLabel: string;
  title: string;
};

const DialogShell = ({
  children,
  dirty = false,
  destructive = false,
  onClose,
  onSubmit,
  submitDisabled = false,
  submitLabel,
  title,
}: DialogShellProps) => {
  const t = useTranslations("clipboard");
  return (
    <Dialog
      dirty={dirty}
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
      open
    >
      <DialogPopup
        backdropClassName="bg-background/50 backdrop-blur-xl"
        mobileLayout={DIALOG_MOBILE_LAYOUT.centered}
        // The Clips window is often a short, wide strip: there the dialog
        // takes width instead of scrolling its content.
        className="bg-popover/92 max-w-sm rounded-[26px] border-0 shadow-2xl backdrop-blur-3xl [@media(max-height:30rem)]:max-w-xl"
        showCloseButton={false}
        viewportClassName="grid-rows-[1fr_auto_1fr] px-5 py-3"
      >
        <Form
          layout="sections"
          onSubmit={(event) => {
            event.preventDefault();
            onSubmit();
          }}
        >
          <DialogHeader className="p-5 pb-0">
            <DialogTitle className="text-sm leading-(--text-sm--line-height)">
              {title}
            </DialogTitle>
          </DialogHeader>
          <DialogPanel className="p-5 pt-4">{children}</DialogPanel>
          <DialogFooter className="px-5 pb-5" variant="bare">
            <DialogClose render={<Button type="button" variant="ghost" />}>
              {t("cancel")}
            </DialogClose>
            <Button
              disabled={submitDisabled}
              disabledReason={t("enterGroupName")}
              type="submit"
              variant={destructive ? "destructive" : "default"}
            >
              {submitLabel}
            </Button>
          </DialogFooter>
        </Form>
      </DialogPopup>
    </Dialog>
  );
};

type ClipboardGroupDialogProps = {
  dialog: ClipboardGroupDialogState;
  onChange: (dialog: ClipboardGroupDialogState) => void;
  onClose: () => void;
  onSubmit: (dialog: ClipboardGroupDialogState) => void;
};

/** A group dialog in the Clips window's own dialog style. */
const ClipboardGroupDialog = ({
  dialog,
  onChange,
  onClose,
  onSubmit,
}: ClipboardGroupDialogProps) => {
  const frame = useClipboardGroupDialogFrame(dialog);
  return (
    <DialogShell
      destructive={frame.destructive}
      dirty={frame.dirty}
      onClose={onClose}
      onSubmit={() => onSubmit(dialog)}
      submitDisabled={frame.submitDisabled}
      submitLabel={frame.submitLabel}
      title={frame.title}
    >
      <ClipboardGroupDialogBody dialog={dialog} onChange={onChange} />
    </DialogShell>
  );
};

type ClipboardDialogProps = {
  groups: readonly ClipboardGroup[];
  dialog: ClipboardDialogState;
  onChange: (dialog: ClipboardDialogState) => void;
  onCommand: (
    command: string,
    args?: Record<string, unknown>,
    onSuccess?: () => void,
  ) => void;
  onGroupDialogSubmit: (
    dialog: ClipboardGroupDialogState,
    onSuccess: () => void,
    onFailure?: () => void,
  ) => void;
  onRetention: (retention: ClipboardRetention, onSuccess: () => void) => void;
};

const ClipboardDialog = ({
  groups,
  dialog,
  onChange,
  onCommand,
  onGroupDialogSubmit,
  onRetention,
}: ClipboardDialogProps) => {
  const t = useTranslations("clipboard");
  const [creation, setCreation] = useState<"idle" | "saving" | "failed">(
    "idle",
  );
  const creating = creation === "saving";
  const close = () => {
    setCreation("idle");
    onChange({ type: "closed" });
  };

  switch (dialog.type) {
    case "closed":
    case "disconnectAccount":
      // The registry search shows the question about disconnecting.
      return null;
    case "receivePins":
    case "publishPins":
    case "removePins":
      return <ClipboardPinDialog action={dialog} onClose={close} />;
    case "clearHistory":
      return (
        <DialogShell
          destructive
          onClose={close}
          onSubmit={() => {
            onCommand(CLEAR_HISTORY_COMMAND, {}, close);
          }}
          submitLabel={t("clear")}
          title={t("clear")}
        >
          <p className="text-muted-foreground text-sm leading-relaxed text-pretty">
            {t("clearConfirmation")}
          </p>
        </DialogShell>
      );
    case "shortenRetention":
      return (
        <DialogShell
          destructive
          onClose={close}
          onSubmit={() => {
            onRetention(dialog.retention, close);
          }}
          submitLabel={t("deleteOlderClips")}
          title={t("deleteOlderClips")}
        >
          <p className="text-muted-foreground text-sm leading-relaxed text-pretty">
            {t("shorterRetentionConfirmation")}
          </p>
        </DialogShell>
      );
    case "createGroup":
      return (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !creating) {
              close();
            }
          }}
        >
          <DialogPopup
            mobileLayout={DIALOG_MOBILE_LAYOUT.centered}
            className="bg-popover/92 max-w-none border-0 shadow-2xl backdrop-blur-3xl has-[[role=alert]:not(:empty)]:mt-4"
            showCloseButton={false}
            viewportClassName="grid-rows-[1fr_auto_1fr]"
          >
            <DialogTitle className="sr-only">{t("createGroup")}</DialogTitle>
            {/* The extra alert line grows down from the row. The popup's
             top margin keeps the row centred while the line is shown. */}
            <DialogPanel
              className="p-3 has-[[role=alert]:not(:empty)]:pb-7"
              scrollFade={false}
            >
              <NewGroupRow
                groups={groups}
                color={dialog.color}
                name={dialog.name}
                onChange={(fields) => {
                  setCreation("idle");
                  onChange({ ...dialog, ...fields });
                }}
                failed={creation === "failed"}
                onCancel={close}
                onCreate={() => {
                  if (creating) {
                    return;
                  }
                  setCreation("saving");
                  onGroupDialogSubmit(dialog, close, () =>
                    setCreation("failed"),
                  );
                }}
                pending={creating}
              />
            </DialogPanel>
          </DialogPopup>
        </Dialog>
      );
    case "deleteGroup":
    case "editGroup":
      return (
        <ClipboardGroupDialog
          dialog={dialog}
          onChange={onChange}
          onClose={close}
          onSubmit={(submitted) => onGroupDialogSubmit(submitted, close)}
        />
      );
    default: {
      dialog satisfies never;
      return panic(`Unhandled dialog: ${String(dialog)}`);
    }
  }
};

type ClipboardContextMenuState =
  | { type: "closed" }
  | {
      anchor: HTMLElement | { getBoundingClientRect: () => DOMRect };
      item: ClipboardItem;
      // Owned by the open menu, so closing or reopening it drops the preview.
      pastePreview: ClipboardPastePreview;
      type: "open";
    };

type ClipboardDragState =
  | { type: "idle" }
  | {
      itemId: string;
      target: { type: "none" } | { groupId: string | null; type: "group" };
      type: "dragging";
    }
  | {
      groupId: string;
      over: { groupId: string; position: InlineDropPosition } | null;
      type: "reordering";
    };

type ClipboardContextMenuProps = {
  groupLimit: number;
  groups: ClipboardGroup[];
  menu: Exclude<ClipboardContextMenuState, { type: "closed" }>;
  onClose: () => void;
  onCopy: (item: ClipboardItem, format: ClipboardCopyFormat) => void;
  onCreateGroup: (itemId: string) => void;
  onDelete: (id: string) => void;
  onDuplicate: (id: string) => void;
  onEdit: (id: string) => void;
  onExcludeSourceApp: (id: string) => void;
  onMove: (id: string, groupId: string | null) => void;
  onPastePreviewChange: (preview: ClipboardPastePreview) => void;
  sourceAppExclusionLimit: number;
  sourceAppExclusions: ClipboardSourceAppExclusion[];
};

const ClipboardContextMenu = ({
  groupLimit,
  groups,
  menu,
  onClose,
  onCopy,
  onCreateGroup,
  onDelete,
  onDuplicate,
  onEdit,
  onExcludeSourceApp,
  onMove,
  onPastePreviewChange,
  sourceAppExclusionLimit,
  sourceAppExclusions,
}: ClipboardContextMenuProps) => {
  const t = useTranslations("clipboard");
  const sourceApp = menu.item.sourceApp;
  const sourceAppCanBeExcluded =
    typeof sourceApp?.identifier === "string" &&
    !sourceAppExclusions.some(
      ({ identifier }) =>
        identifier.toLowerCase() === sourceApp.identifier?.toLowerCase(),
    );

  return (
    <Menu
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
      open
    >
      <MenuTrigger nativeButton={false} render={<span className="sr-only" />} />
      <MenuPopup anchor={menu.anchor} className="w-56" finalFocus={false}>
        {menu.item.type === "formattedText" ? (
          <MenuSub
            onOpenChange={(open) => {
              if (!open) {
                onPastePreviewChange(NO_CLIPBOARD_PASTE_PREVIEW);
              }
            }}
          >
            <MenuSubTrigger className="min-h-11 rounded-xl">
              <ClipboardIcon />
              {t("pasteTextAs")}
            </MenuSubTrigger>
            <MenuSubPopup className="w-56">
              <MenuItem
                className="min-h-11 rounded-xl"
                onClick={() => {
                  onCopy(menu.item, "original");
                  onClose();
                }}
                onFocus={() =>
                  onPastePreviewChange(
                    clipboardPastePreview(menu.item, "original"),
                  )
                }
              >
                <CopyPlusIcon />
                {t("originalFormatting")}
              </MenuItem>
              <MenuItem
                className="min-h-11 rounded-xl"
                onBlur={() => onPastePreviewChange(NO_CLIPBOARD_PASTE_PREVIEW)}
                onClick={() => {
                  onCopy(menu.item, "plainText");
                  onClose();
                }}
                onFocus={() =>
                  onPastePreviewChange(
                    clipboardPastePreview(menu.item, "plainText"),
                  )
                }
              >
                <FileTextIcon />
                {t("plainText")}
              </MenuItem>
            </MenuSubPopup>
          </MenuSub>
        ) : null}
        <MenuItem
          className="min-h-11 rounded-xl"
          onClick={() => {
            onEdit(menu.item.id);
            onClose();
          }}
        >
          <PencilIcon />
          {t("editItem")}
        </MenuItem>
        <MenuItem
          className="min-h-11 rounded-xl"
          onClick={() => {
            onDuplicate(menu.item.id);
            onClose();
          }}
        >
          <CopyPlusIcon />
          {t("duplicateItem")}
        </MenuItem>
        <MenuSub>
          <MenuSubTrigger className="min-h-11 rounded-xl">
            <FolderInputIcon />
            {t("moveToGroup")}
          </MenuSubTrigger>
          <MenuSubPopup className="max-h-72 w-56">
            <MenuRadioGroup
              value={menu.item.groupId ?? CLIPBOARD_NO_GROUP_DROP_ID}
            >
              {[{ color: null, id: null, name: t("noGroup") }, ...groups].map(
                (group) => (
                  <MenuRadioItem
                    className="min-h-11 rounded-xl"
                    key={group.id ?? CLIPBOARD_NO_GROUP_DROP_ID}
                    onClick={() => {
                      onMove(menu.item.id, group.id);
                      onClose();
                    }}
                    value={group.id ?? CLIPBOARD_NO_GROUP_DROP_ID}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <span
                        aria-hidden="true"
                        className={cn(
                          "size-2.5 shrink-0 rounded-full",
                          group.color === null && "border-border border",
                        )}
                        style={
                          group.color === null
                            ? undefined
                            : {
                                backgroundColor: group.color,
                              }
                        }
                      />
                      <TruncatedText dir="auto">{group.name}</TruncatedText>
                    </span>
                  </MenuRadioItem>
                ),
              )}
            </MenuRadioGroup>
            <MenuSeparator />
            <MenuItem
              className="min-h-11 rounded-xl"
              disabled={groups.length >= groupLimit}
              onClick={() => {
                onClose();
                onCreateGroup(menu.item.id);
              }}
            >
              <FolderPlusIcon />
              {t("createGroup")}
            </MenuItem>
          </MenuSubPopup>
        </MenuSub>
        {sourceAppCanBeExcluded ? (
          <>
            <MenuSeparator />
            <MenuItem
              className="min-h-11 rounded-xl"
              disabled={sourceAppExclusions.length >= sourceAppExclusionLimit}
              onClick={() => {
                onExcludeSourceApp(menu.item.id);
                onClose();
              }}
            >
              <ShieldAlertIcon />
              <span>
                {t.rich("excludeSourceApp", {
                  bdi: (chunks) => <bdi dir="auto">{chunks}</bdi>,
                  source: sourceApp.name,
                })}
              </span>
            </MenuItem>
          </>
        ) : null}
        <MenuSeparator />
        <MenuItem
          className="min-h-11 rounded-xl"
          onClick={() => {
            onDelete(menu.item.id);
            onClose();
          }}
          variant="destructive"
        >
          <Trash2Icon />
          {t("deleteItem")}
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
};

function reportShortcutReadFailure(rejection?: unknown) {
  reportDesktopError({
    code: DESKTOP_TELEMETRY_ERROR_CODES.invokeFailed,
    operation: DESKTOP_TELEMETRY_OPERATIONS.shortcutUpdate,
    ...rejectionReason(rejection),
    window: DESKTOP_TELEMETRY_WINDOWS.clipboard,
  });
}

type ClipboardWelcomeDialogProps = {
  onClose: () => void;
  connectionStatus: DesktopConnectionStatus;
  connectionError: string | null;
  connectControl: ReactNode;
  onRetryConnection: () => void;
};

const AUTOSTART_ERROR = {
  read: "read",
  update: "update",
} as const;

type AutostartError = (typeof AUTOSTART_ERROR)[keyof typeof AUTOSTART_ERROR];

type AutostartChoiceState =
  | { status: "loading" }
  | {
      enabled: boolean;
      error: AutostartError | null;
      initialEnabled: boolean | null;
      status: "ready";
    }
  | {
      enabled: boolean;
      initialEnabled: boolean | null;
      status: "saving";
    };

const ClipboardWelcomeDialog = ({
  onClose,
  connectionStatus,
  connectionError,
  connectControl,
  onRetryConnection,
}: ClipboardWelcomeDialogProps) => {
  const t = useTranslations("clipboard");
  const settingsT = useTranslations("settings");
  const [autostartChoice, setAutostartChoice] = useState<AutostartChoiceState>({
    status: "loading",
  });
  const [shortcut] = useClipboardShortcut(reportShortcutReadFailure);
  const locale = useLocale();
  const layout = useKeyboardLayout();
  const shortcutFeatures = shortcut
    ? [
        {
          description: t("welcomeShortcutDescription", {
            shortcut: formatShortcut({
              keys: shortcut.keys,
              layout,
              locale,
              platform: DESKTOP_PLATFORM,
            }),
          }),
          icon: KeyboardIcon,
          title: t("welcomeShortcutTitle"),
        },
      ]
    : [];
  const features = [
    {
      description: t(
        IMAGE_CLIPBOARD_CAPTURE_SUPPORTED
          ? "welcomeCaptureDescription"
          : "welcomeCaptureDescriptionTextOnly",
      ),
      icon: ClipboardIcon,
      title: t("welcomeCaptureTitle"),
    },
    ...shortcutFeatures,
    {
      description: t("welcomeLocalDescription"),
      icon: LockKeyholeIcon,
      title: t("welcomeLocalTitle"),
    },
  ];

  useMountEffect(() => {
    let mounted = true;
    void invoke<boolean>("is_autostart_enabled")
      .then((enabled) => {
        if (!mounted) {
          return undefined;
        }
        setAutostartChoice({
          enabled,
          error: null,
          initialEnabled: enabled,
          status: "ready",
        });
        return undefined;
      })
      .catch((error: unknown) => {
        reportDesktopError({
          code: DESKTOP_TELEMETRY_ERROR_CODES.invokeFailed,
          detail: describeError(error),
          operation: DESKTOP_TELEMETRY_OPERATIONS.autostartRead,
          window: DESKTOP_TELEMETRY_WINDOWS.clipboard,
        });
        if (!mounted) {
          return;
        }
        setAutostartChoice({
          enabled: false,
          error: AUTOSTART_ERROR.read,
          initialEnabled: null,
          status: "ready",
        });
      });
    return () => {
      mounted = false;
    };
  });

  const completeWelcome = () => {
    if (autostartChoice.status === "loading") {
      return;
    }
    if (autostartChoice.status === "saving") {
      return;
    }
    const { enabled, initialEnabled } = autostartChoice;
    if (enabled === initialEnabled || (initialEnabled === null && !enabled)) {
      onClose();
      return;
    }
    setAutostartChoice({ enabled, initialEnabled, status: "saving" });
    void invoke<boolean>("set_autostart", { enabled })
      .then((updatedEnabled) => {
        if (updatedEnabled === enabled) {
          onClose();
          return undefined;
        }
        reportDesktopError({
          code: DESKTOP_TELEMETRY_ERROR_CODES.invalidResponse,
          operation: DESKTOP_TELEMETRY_OPERATIONS.autostartUpdate,
          window: DESKTOP_TELEMETRY_WINDOWS.clipboard,
        });
        setAutostartChoice({
          enabled,
          error: AUTOSTART_ERROR.update,
          initialEnabled,
          status: "ready",
        });
        return undefined;
      })
      .catch((error: unknown) => {
        reportDesktopError({
          code: DESKTOP_TELEMETRY_ERROR_CODES.invokeFailed,
          detail: describeError(error),
          operation: DESKTOP_TELEMETRY_OPERATIONS.autostartUpdate,
          window: DESKTOP_TELEMETRY_WINDOWS.clipboard,
        });
        setAutostartChoice({
          enabled,
          error: AUTOSTART_ERROR.update,
          initialEnabled,
          status: "ready",
        });
      });
  };

  const autostartEnabled =
    autostartChoice.status === "loading" ? false : autostartChoice.enabled;
  const autostartError =
    autostartChoice.status === "ready" ? autostartChoice.error : null;
  const autostartErrorMessage =
    autostartError === AUTOSTART_ERROR.read
      ? settingsT("errorReadState")
      : settingsT("errorUpdateAutostart");

  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open) {
          completeWelcome();
        }
      }}
      open
    >
      <DialogPopup
        backdropClassName="bg-background/54 backdrop-blur-xl"
        mobileLayout={DIALOG_MOBILE_LAYOUT.centered}
        className="bg-popover/94 max-w-xl rounded-[28px] border-0 shadow-2xl backdrop-blur-3xl"
        showCloseButton={false}
        viewportClassName="grid-rows-[1fr_auto_1fr] p-4"
      >
        <DialogFormState
          dirty={
            autostartChoice.status === "ready" &&
            autostartChoice.enabled !==
              (autostartChoice.initialEnabled ?? false)
          }
          onDiscard={() => {
            if (autostartChoice.status === "ready") {
              setAutostartChoice({
                enabled: autostartChoice.initialEnabled ?? false,
                error: null,
                initialEnabled: autostartChoice.initialEnabled,
                status: "ready",
              });
            }
          }}
        />
        <DialogHeader className="flex-row items-start gap-4 px-5 pt-5 pb-2 text-start">
          <span className="grid size-11 shrink-0 place-items-center rounded-2xl bg-[var(--option-blue-bg)] text-[var(--option-blue-fg)] shadow-sm">
            <ClipboardIcon aria-hidden="true" className="size-5" />
          </span>
          <span className="min-w-0">
            <DialogTitle className="text-lg leading-tight text-balance">
              {t("welcomeTitle")}
            </DialogTitle>
            <DialogDescription className="mt-1 leading-relaxed text-pretty">
              {t("welcomeDescription")}
            </DialogDescription>
          </span>
        </DialogHeader>
        <DialogPanel className="px-5 pt-2 pb-1" scrollFade={false}>
          {connectionStatus === "disconnected" ||
          connectionStatus === "expired" ||
          connectionStatus === "reconnectRequired" ? (
            <p className="text-muted-foreground mb-3 text-sm leading-relaxed">
              {settingsT(
                connectionStatus === "expired" ||
                  connectionStatus === "reconnectRequired"
                  ? "connectionExpiredDescription"
                  : "connectToStellaDescription",
              )}
            </p>
          ) : null}
          {connectionError ? (
            <p className="text-destructive mb-3 text-sm" role="alert">
              {connectionError}
            </p>
          ) : null}
          <div className="bg-muted/48 divide-border/70 divide-y rounded-2xl px-4 shadow-sm">
            {features.map(({ description, icon: Icon, title }) => (
              <div
                className="flex min-h-14 items-center gap-3 py-2"
                key={title}
              >
                <Icon
                  aria-hidden="true"
                  className="size-4 shrink-0 text-[var(--option-blue)]"
                />
                <p className="min-w-0 text-sm leading-snug text-pretty">
                  <span className="text-foreground font-semibold">{title}</span>{" "}
                  <span className="text-muted-foreground">{description}</span>
                </p>
              </div>
            ))}
          </div>
          <Label
            className="bg-muted/48 mt-3 min-h-14 w-full cursor-pointer items-start gap-3 rounded-2xl px-4 py-3"
            htmlFor="clipboard-welcome-autostart"
          >
            <Checkbox
              checked={autostartEnabled}
              className="mt-0.5"
              disabled={autostartChoice.status !== "ready"}
              id="clipboard-welcome-autostart"
              onCheckedChange={(enabled) => {
                if (autostartChoice.status !== "ready") {
                  return;
                }
                setAutostartChoice({
                  enabled,
                  error: null,
                  initialEnabled: autostartChoice.initialEnabled,
                  status: "ready",
                });
              }}
            />
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-medium">
                {settingsT("startOnLogin")}
              </span>
              <span className="text-muted-foreground mt-1 block text-sm leading-relaxed">
                {settingsT("startOnLoginDescription")}
              </span>
              {autostartError ? (
                <span
                  className="text-destructive mt-1 block text-xs leading-relaxed"
                  role="alert"
                >
                  {autostartErrorMessage}
                </span>
              ) : null}
            </span>
          </Label>
        </DialogPanel>
        <DialogFooter className="px-5 pb-5" variant="bare">
          {connectionStatus === "disconnected" ||
          connectionStatus === "expired" ||
          connectionStatus === "reconnectRequired"
            ? connectControl
            : null}
          {connectionStatus === "unavailable" ? (
            <Button
              className="min-h-11 rounded-xl"
              onClick={onRetryConnection}
              type="button"
            >
              {settingsT("tryAgain")}
            </Button>
          ) : null}
          <Button
            className="min-h-11 rounded-xl"
            disabled={autostartChoice.status !== "ready"}
            disabledReason={
              autostartChoice.status === "saving"
                ? t("savingAutostart")
                : t("loadingAutostart")
            }
            onClick={completeWelcome}
            type="button"
            variant={
              connectionStatus === "disconnected" ||
              connectionStatus === "expired" ||
              connectionStatus === "reconnectRequired"
                ? "outline"
                : "default"
            }
          >
            {t("welcomeStart")}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
};

const ClipboardApp = () => {
  const t = useTranslations("clipboard");
  const locale = useLocale();
  const tTranscribe = useTranslations("transcribe");
  const tAction = useTranslations("shortcut.action");
  const dictationAvailability = useDictationAvailability(
    DESKTOP_TELEMETRY_WINDOWS.clipboard,
  );
  const railDirection = isUiLocale(locale)
    ? getUiLocaleDirection(locale)
    : "ltr";
  const searchInputRef = useRef<HTMLInputElement>(null);
  const connectionFlowRef = useRef<"signIn" | "idle">("idle");
  const timelineRef = useRef<HTMLDivElement>(null);
  const controlsRef = useRef<HTMLElement>(null);
  const timelineRailRef = useRef<HTMLDivElement>(null);
  const { railRef: observeTimelineRail, viewport: railViewport } =
    useRailViewport();
  const attachTimelineRail = (node: HTMLDivElement | null) => {
    timelineRailRef.current = node;
    observeTimelineRail(node);
    const stopFading = fadeScrollEdges(node);
    // A returned cleanup replaces React's detach call with `null`.
    return () => {
      stopFading?.();
      timelineRailRef.current = null;
      observeTimelineRail(null);
    };
  };
  // Initial focus belongs to the window attaching, not to every commit: an
  // inline ref reruns on each render and would pull focus off the body
  // whenever an unrelated render (a deferred filter catching up) lands.
  const attachTimeline = (node: HTMLDivElement | null) => {
    timelineRef.current = node;
    focusTimeline(node);
    return () => {
      timelineRef.current = null;
    };
  };
  const railPointerRef = useRef<ClipboardPointerPosition | null>(null);
  const contextMenuTriggerRef = useRef<HTMLElement>(null);
  const selectionBarRef = useRef<HTMLDivElement>(null);
  const snapshotRequestIdRef = useRef(0);
  const captureUpdatesRef = useRef<ClipboardCaptureUpdate[]>([]);
  const snapshotPendingRef = useRef(false);
  const appliedRevisionRef = useRef(0);
  // Whether any snapshot was applied; captures need one to apply to.
  const snapshotAppliedRef = useRef(false);
  const [ageReferenceTime, setAgeReferenceTime] = useState(
    () => Temporal.Now.instant().epochMilliseconds,
  );
  const [query, setQuery] = useState("");
  const [searchOptions, setSearchOptions] = useState<ClipboardSearchOptions>(
    DEFAULT_CLIPBOARD_SEARCH_OPTIONS,
  );
  const activeSearchOptionCount =
    activeClipboardSearchOptionCount(searchOptions);
  const [searchSource, setSearchSource] =
    useState<ClipboardSearchScope>("clips");
  const [registryQueryHeld, setRegistryQueryHeld] = useState(false);
  // The clip deleted last can be put back until the window closes.
  const [deletion, setDeletion] = useState<"none" | "undoable">("none");
  const deletionShown = deletion === "undoable" && searchSource === "clips";
  const [searchComposing, setSearchComposing] = useState(false);
  const [cursor, setCursor] = useState<ClipboardCursor>({ id: null, index: 0 });
  const setSelectedIndex = (index: number) => setCursor({ id: null, index });
  const [{ snapshot, selection, read: historyRead }, dispatchClipboard] =
    useReducer(clipboardHistory, {
      read: "reading",
      snapshot: EMPTY_SNAPSHOT,
      selection: { ids: [], session: 0, copy: "idle" },
    });
  const [selectedGroupId, setSelectedGroupId] = useState<string | null>(null);
  const [appError, setError] = useState<ClipboardAppError | null>(null);
  const copyFailed = useClipsCopyFailed();
  const [dialog, setDialog] = useState<ClipboardDialogState>({
    type: "closed",
  });
  const [contextMenu, setContextMenu] = useState<ClipboardContextMenuState>({
    type: "closed",
  });
  const [dragState, setDragState] = useState<ClipboardDragState>({
    type: "idle",
  });
  const [welcomeDismissed, setWelcomeDismissed] = useState(false);
  const [welcomeRequested, setWelcomeRequested] = useState(false);
  const errorReadHistory = t("errorReadHistory");
  const welcomeOpen =
    welcomeRequested ||
    (snapshot.welcomeStatus === "pending" && !welcomeDismissed);

  useExternalSyncEffect(() => {
    if (historyRead !== "read") {
      return;
    }
    markClipboardSnapshotApplied(snapshot);
  }, [historyRead, snapshot]);

  const activeGroup =
    snapshot.groups.find((group) => group.id === selectedGroupId) ?? null;
  const activeGroupId = activeGroup?.id ?? null;
  // The window's group tint fades out on opacity, so its colour outlives the
  // filter: `--clipboard-window-tint` keeps the last group's colour while
  // `--clipboard-group-accent` follows the active group only.
  const activeGroupColor = activeGroup?.color ?? null;
  const [prevActiveGroupColor, setPrevActiveGroupColor] = useState<
    string | null
  >(activeGroupColor);
  const [lastGroupAccent, setLastGroupAccent] = useState<string | null>(
    activeGroupColor,
  );
  if (prevActiveGroupColor !== activeGroupColor) {
    setPrevActiveGroupColor(activeGroupColor);
    if (activeGroupColor !== null) {
      setLastGroupAccent(activeGroupColor);
    }
  }
  const windowTint = activeGroupColor ?? lastGroupAccent;
  // Typing must never wait on filtering and card re-render: the rail catches
  // up in a deferred render that further keystrokes interrupt. Clearing stays
  // synchronous (the empty filter is free) so the reopen reset can focus the
  // newest card in the same flushSync commit.
  const deferredQuery = useDeferredValue(query);
  const filterQuery = query === "" ? query : deferredQuery;
  // A search inside a group lists the group's matches, then every other
  // match after a divider.
  const railItems = clipboardRailItems(
    snapshot.items,
    filterQuery,
    activeGroupId,
    searchOptions,
  );
  const filteredItems = railItems.items;

  // The drawn list and what acts on it switch together: `useLatestCallback`
  // would keep the previous list until passive effects run, and a history
  // read or a key press in between would take another clip.
  const holdCursorRef = useLatest(() => {
    // Results still on their way start from the first one.
    if (query !== filterQuery) {
      return;
    }
    setCursor(
      clipboardHeldCursor({
        cursor,
        items: filteredItems,
        searching: filterQuery.trim() !== "",
      }),
    );
  });

  useExternalSyncEffect(() => {
    markClipboardShellCommit();
    let disposed = false;
    let notifiedRevision = 0;
    const readSnapshot = () => {
      captureUpdatesRef.current = [];
      snapshotPendingRef.current = true;
      const requestId = snapshotRequestIdRef.current + 1;
      snapshotRequestIdRef.current = requestId;
      void measureClipboardSnapshotRequest(
        invoke<unknown>("clipboard_get_snapshot"),
      )
        .then((value) => {
          if (disposed || requestId !== snapshotRequestIdRef.current) {
            return undefined;
          }
          snapshotPendingRef.current = false;
          if (!isClipboardSnapshot(value)) {
            captureUpdatesRef.current = [];
            reportDesktopError({
              code: DESKTOP_TELEMETRY_ERROR_CODES.invalidResponse,
              operation: DESKTOP_TELEMETRY_OPERATIONS.clipboardHistoryRead,
              window: DESKTOP_TELEMETRY_WINDOWS.clipboard,
            });
            dispatchClipboard({ type: "snapshotFailed" });
            setError({ message: errorReadHistory, source: "read" });
            return undefined;
          }
          holdCursorRef.current();
          dispatchClipboard({ type: "snapshotReceived", snapshot: value });
          snapshotAppliedRef.current = true;
          appliedRevisionRef.current = Math.max(
            appliedRevisionRef.current,
            value.revision,
          );
          let refreshRequired = false;
          const pendingUpdates = [...captureUpdatesRef.current].sort(
            (left, right) => left.revision - right.revision,
          );
          for (const update of pendingUpdates) {
            if (update.revision <= appliedRevisionRef.current) {
              continue;
            }
            if (update.revision !== appliedRevisionRef.current + 1) {
              refreshRequired = true;
              continue;
            }
            holdCursorRef.current();
            dispatchClipboard({ type: "captureReceived", update });
            appliedRevisionRef.current = update.revision;
          }
          captureUpdatesRef.current = [];
          if (
            refreshRequired ||
            notifiedRevision > appliedRevisionRef.current
          ) {
            readSnapshot();
          }
          setError((current) => (current?.source === "read" ? null : current));
          return undefined;
        })
        .catch((error: unknown) => {
          if (disposed || requestId !== snapshotRequestIdRef.current) {
            return;
          }
          snapshotPendingRef.current = false;
          captureUpdatesRef.current = [];
          reportDesktopError({
            code: DESKTOP_TELEMETRY_ERROR_CODES.invokeFailed,
            detail: describeError(error),
            operation: DESKTOP_TELEMETRY_OPERATIONS.clipboardHistoryRead,
            window: DESKTOP_TELEMETRY_WINDOWS.clipboard,
          });
          dispatchClipboard({ type: "snapshotFailed" });
          setError({ message: errorReadHistory, source: "read" });
        });
    };
    readSnapshot();
    const stopListening = subscribeDesktopEvent<unknown>({
      event: CLIPBOARD_HISTORY_CHANGED_EVENT,
      handler: ({ payload }) => {
        if (payload === null) {
          readSnapshot();
          return;
        }
        if (!isClipboardCaptureRevision(payload)) {
          reportDesktopError({
            code: DESKTOP_TELEMETRY_ERROR_CODES.invalidResponse,
            operation: DESKTOP_TELEMETRY_OPERATIONS.clipboardHistoryRead,
            window: DESKTOP_TELEMETRY_WINDOWS.clipboard,
          });
          setError({ message: errorReadHistory, source: "read" });
          return;
        }
        notifiedRevision = Math.max(notifiedRevision, payload.revision);
        if (
          payload.revision <= appliedRevisionRef.current ||
          snapshotPendingRef.current
        ) {
          return;
        }
        void invoke<unknown>("clipboard_get_capture_update", {
          revision: payload.revision,
        })
          .then((update) => {
            if (disposed) {
              return undefined;
            }
            // Only the most recent capture is retained natively. A gap or a
            // mutation invalidating it recovers through the authorized snapshot.
            if (update === null) {
              if (
                !snapshotPendingRef.current &&
                notifiedRevision > appliedRevisionRef.current
              ) {
                readSnapshot();
              }
              return undefined;
            }
            if (
              !isClipboardCaptureUpdate(update) ||
              update.revision !== payload.revision
            ) {
              reportDesktopError({
                code: DESKTOP_TELEMETRY_ERROR_CODES.invalidResponse,
                operation: DESKTOP_TELEMETRY_OPERATIONS.clipboardHistoryRead,
                window: DESKTOP_TELEMETRY_WINDOWS.clipboard,
              });
              setError({ message: errorReadHistory, source: "read" });
              return undefined;
            }
            if (update.revision <= appliedRevisionRef.current) {
              return undefined;
            }
            if (snapshotPendingRef.current) {
              captureUpdatesRef.current.push(update);
              return undefined;
            }
            // A gap, or no snapshot yet to apply it to (the first read
            // failed): the full snapshot brings it.
            if (
              !snapshotAppliedRef.current ||
              update.revision !== appliedRevisionRef.current + 1
            ) {
              readSnapshot();
              captureUpdatesRef.current.push(update);
              return undefined;
            }
            holdCursorRef.current();
            dispatchClipboard({ type: "captureReceived", update });
            appliedRevisionRef.current = update.revision;
            return undefined;
          })
          .catch((error: unknown) => {
            if (disposed) {
              return;
            }
            reportDesktopError({
              code: DESKTOP_TELEMETRY_ERROR_CODES.invokeFailed,
              detail: describeError(error),
              operation: DESKTOP_TELEMETRY_OPERATIONS.clipboardHistoryRead,
              window: DESKTOP_TELEMETRY_WINDOWS.clipboard,
            });
            setError({ message: errorReadHistory, source: "read" });
          });
      },
      onError: (rejection) => {
        reportDesktopError({
          code: DESKTOP_TELEMETRY_ERROR_CODES.eventSubscriptionFailed,
          operation: DESKTOP_TELEMETRY_OPERATIONS.clipboardHistorySubscribe,
          ...rejectionReason(rejection),
          window: DESKTOP_TELEMETRY_WINDOWS.clipboard,
        });
        setError({ message: errorReadHistory, source: "read" });
      },
      // Re-read once the subscription exists: the off-mutex initialization
      // may have installed history and emitted its one-shot change event
      // between the first read and this listener, which would otherwise
      // leave the window stuck on the empty initializing snapshot.
      onSubscribed: readSnapshot,
    });
    return () => {
      disposed = true;
      stopListening();
    };
  }, [errorReadHistory, holdCursorRef]);

  const railDivider = clipboardRailDivider(
    railItems.dividerIndex,
    CLIPBOARD_CARD_GAP,
  );
  const groupsById = new Map(snapshot.groups.map((group) => [group.id, group]));
  const sourceAppVisuals = new Map(
    snapshot.sourceAppVisuals.map((visual) => [visual.key, visual]),
  );
  const activeIndex = clipboardCursorIndex(cursor, filteredItems);
  const activeItem = filteredItems.at(activeIndex);
  const activeItemId = activeItem?.id;
  // Copy and delete act on the list the current query produces: while the
  // deferred render is pending the rail still shows the previous query's
  // list, and acting on it would hand over the wrong clip. Resolved on
  // demand inside the key handlers so the keystroke render itself never
  // pays for a filter; identical to the rendered list once settled. Outside
  // the clips scope no clip is shown, so no key acts on one.
  const resolveActionItems = () =>
    clipboardActionItems(
      searchSource,
      query === filterQuery
        ? filteredItems
        : clipboardRailItems(
            snapshot.items,
            query,
            activeGroupId,
            searchOptions,
          ).items,
    );
  const resolveActionItem = () => {
    const items = resolveActionItems();
    return items.at(clipboardCursorIndex(cursor, items));
  };
  const railWindow = clipboardRailWindow({
    activeIndex,
    divider: railDivider,
    itemCount: filteredItems.length,
    overscan: CLIPBOARD_RAIL_OVERSCAN,
    scrollOffset: railViewport.scrollOffset,
    stride: CLIPBOARD_CARD_STRIDE,
    viewportWidth: railViewport.width,
  });

  const railSpacers = clipboardRailSpacers({
    divider: railDivider,
    gap: CLIPBOARD_CARD_GAP,
    itemCount: filteredItems.length,
    stride: CLIPBOARD_CARD_STRIDE,
    window: railWindow,
  });

  const requestHide = () => {
    void invoke("clipboard_hide").catch((error: unknown) => {
      reportDesktopError({
        code: DESKTOP_TELEMETRY_ERROR_CODES.invokeFailed,
        detail: describeError(error),
        operation: DESKTOP_TELEMETRY_OPERATIONS.clipboardWindowHide,
        window: DESKTOP_TELEMETRY_WINDOWS.clipboard,
      });
      setError({ message: t("errorUpdateHistory"), source: "operation" });
    });
  };

  const prepareNextOpen = () => {
    if (connectionFlowRef.current === "signIn") {
      return;
    }
    if (welcomeOpen) {
      return;
    }
    // The parked panel is painted before it opens again. Prepare that frame
    // now, and prevent WebKit from restoring focus to the old card.
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
    railPointerRef.current = null;
    flushSync(() => {
      setQuery("");
      setSearchSource("clips");
      setSearchComposing(false);
      setSelectedIndex(0);
    });
    timelineRailRef.current?.scrollTo({ behavior: "instant", left: 0 });
  };

  const startSession = () => {
    dispatchClipboard({ type: "sessionStarted" });
    setDeletion("none");
    setAgeReferenceTime(Temporal.Now.instant().epochMilliseconds);
    // The pointer may have moved while the window was hidden; the next
    // pointer move only seeds the position.
    railPointerRef.current = null;
    if (connectionFlowRef.current === "signIn") {
      connectionFlowRef.current = "idle";
      searchInputRef.current?.focus();
      return;
    }
    if (welcomeOpen) {
      return;
    }
    flushSync(() => {
      setQuery("");
      setSearchSource("clips");
      setSearchComposing(false);
      setSelectedIndex(0);
    });
    const newestItem = filterClipboardItems(
      snapshot.items,
      "",
      activeGroupId,
    ).at(0);
    if (newestItem) {
      revealCard({
        rail: timelineRailRef.current,
        id: newestItem.id,
        focus: true,
      });
      return;
    }
    timelineRef.current?.focus();
  };

  useExternalSyncEffect(() => {
    const focusActiveCard = () => {
      if (activeItemId) {
        revealCard({
          rail: timelineRailRef.current,
          id: activeItemId,
          focus: true,
        });
        return;
      }
      timelineRef.current?.focus();
    };
    // A card other than the active one holds focus when a snapshot landed
    // after an open (a clip copied right before it slid in at the front);
    // focus follows the selection.
    const focusedCardId =
      document.activeElement?.closest<HTMLElement>("[data-clipboard-id]")
        ?.dataset["clipboardId"] ?? null;
    if (
      !welcomeOpen &&
      document.hasFocus() &&
      (document.activeElement === document.body ||
        document.activeElement === timelineRef.current ||
        (focusedCardId !== null && focusedCardId !== activeItemId))
    ) {
      focusActiveCard();
    }
    // Only places focus nobody holds, so the page focus events WebView2 also
    // fires for focus moves inside the window leave state alone; sessions
    // follow the native window events below.
    const placeLostFocus = () => {
      if (
        !welcomeOpen &&
        (document.activeElement === document.body ||
          document.activeElement === timelineRef.current)
      ) {
        focusActiveCard();
      }
    };
    window.addEventListener("focus", placeLostFocus);
    return () => window.removeEventListener("focus", placeLostFocus);
  }, [activeItemId, snapshot.items, welcomeOpen]);

  const nextGroupColor = nextClipboardGroupColor(snapshot.groups);
  // Until the first history read lands an empty list means nothing yet; a
  // failed first read shows its error instead of placeholders.
  const historyLoading = historyRead === "reading";
  let emptyStateTitle = t("emptyTitle");
  if (filterQuery) {
    emptyStateTitle = t("noResults");
  } else if (activeGroupId) {
    emptyStateTitle = t("groupEmpty");
  }

  // oxlint-disable-next-line no-manual-memo/no-manual-memo -- react/exhaustive-deps cannot see compiler memoization, and this value is an effect dependency
  const applySnapshotCommand = useCallback(
    (
      command: string,
      args: Record<string, unknown> = {},
      onSuccess?: () => void,
    ) => {
      setError((current) => (current?.source === "operation" ? null : current));
      void invoke<unknown>(command, args)
        .then((value) => {
          if (isClipboardSnapshot(value)) {
            appliedRevisionRef.current = Math.max(
              appliedRevisionRef.current,
              value.revision,
            );
            holdCursorRef.current();
            dispatchClipboard({ type: "snapshotReceived", snapshot: value });
            snapshotAppliedRef.current = true;
            if (command === DELETE_ITEM_COMMAND) {
              setDeletion(isUndoableDeletion(value) ? "undoable" : "none");
            }
            if (ENDS_UNDO_COMMANDS.has(command)) {
              setDeletion("none");
            }
            onSuccess?.();
            return undefined;
          }
          reportDesktopError({
            code: DESKTOP_TELEMETRY_ERROR_CODES.invalidResponse,
            operation: DESKTOP_TELEMETRY_OPERATIONS.clipboardHistoryUpdate,
            window: DESKTOP_TELEMETRY_WINDOWS.clipboard,
          });
          setError({
            message: t("errorUpdateHistory"),
            source: "operation",
          });
          return undefined;
        })
        .catch((error: unknown) => {
          reportDesktopError({
            code: DESKTOP_TELEMETRY_ERROR_CODES.invokeFailed,
            detail: describeError(error),
            operation: DESKTOP_TELEMETRY_OPERATIONS.clipboardHistoryUpdate,
            window: DESKTOP_TELEMETRY_WINDOWS.clipboard,
          });
          setError({
            message: t("errorUpdateHistory"),
            source: "operation",
          });
        });
    },
    [holdCursorRef, t],
  );

  const deleteItem = (id: string) => {
    applySnapshotCommand(DELETE_ITEM_COMMAND, { id });
  };

  const undoDeletion = () => {
    applySnapshotCommand(RESTORE_DELETED_ITEM_COMMAND);
  };

  /** Applies the settings a settings command answers with; the change event
   *  it sends brings the clips it touched. */
  // oxlint-disable-next-line no-manual-memo/no-manual-memo -- react/exhaustive-deps cannot see compiler memoization, and this value is an effect dependency
  const applySettingsCommand = useCallback(
    (
      command: Promise<ClipboardSettingsSnapshot | null>,
      onSuccess?: () => void,
      onFailure?: () => void,
    ) => {
      setError((current) => (current?.source === "operation" ? null : current));
      const failed = () => {
        if (onFailure) {
          onFailure();
          return;
        }
        setError({ message: t("errorUpdateHistory"), source: "operation" });
      };
      void command
        .then((settings) => {
          if (settings) {
            dispatchClipboard({ type: "settingsReceived", settings });
            onSuccess?.();
            return undefined;
          }
          reportDesktopError({
            code: DESKTOP_TELEMETRY_ERROR_CODES.invalidResponse,
            operation: DESKTOP_TELEMETRY_OPERATIONS.clipboardHistoryUpdate,
            window: DESKTOP_TELEMETRY_WINDOWS.clipboard,
          });
          failed();
          return undefined;
        })
        .catch((error: unknown) => {
          reportDesktopError({
            code: DESKTOP_TELEMETRY_ERROR_CODES.invokeFailed,
            detail: describeError(error),
            operation: DESKTOP_TELEMETRY_OPERATIONS.clipboardHistoryUpdate,
            window: DESKTOP_TELEMETRY_WINDOWS.clipboard,
          });
          failed();
        });
    },
    [t],
  );

  const setRetention = (
    retention: ClipboardRetention,
    onSuccess?: () => void,
  ) => {
    applySettingsCommand(
      clipboardSettingsCommands.setRetention(retention),
      onSuccess,
    );
  };

  const closeWelcome = () => {
    setWelcomeDismissed(true);
    setWelcomeRequested(false);
    if (snapshot.welcomeStatus === "pending") {
      applySnapshotCommand("clipboard_complete_welcome");
    }
  };

  /** A failure stays on screen, or shows on the next open when the window
   *  already hid. */
  const trackCopy = (copying: Promise<unknown>, session: number) => {
    setError((current) => (current?.source === "operation" ? null : current));
    dispatchClipboard({ type: "copyStarted", session });
    void copying
      .then(() => dispatchClipboard({ type: "copySucceeded", session }))
      .catch((error: unknown) => {
        dispatchClipboard({ type: "copyFailed", session });
        // An unrecognised rejection means the clip never left the window.
        const kind = isClipboardCopyError(error) ? error.kind : "copy";
        const feedback = COPY_FAILURE_FEEDBACK[kind];
        reportDesktopError({
          code: DESKTOP_TELEMETRY_ERROR_CODES.invokeFailed,
          operation: feedback.operation,
          window: DESKTOP_TELEMETRY_WINDOWS.clipboard,
        });
        setError({ message: t(feedback.messageKey), source: "operation" });
      });
  };

  const copySelection = (format: ClipboardCopyFormat) => {
    const { ids, session } = selection;
    trackCopy(invoke("clipboard_copy_items", { format, ids }), session);
  };

  const copyItem = (
    item: ClipboardItem,
    format: ClipboardCopyFormat = "original",
  ) => {
    if (selection.ids.length > 0) {
      copySelection(format);
      return;
    }
    trackCopy(
      invoke("clipboard_copy_item", { format, id: item.id }),
      selection.session,
    );
  };

  const clearSelection = () => {
    // The selection bar unmounts with focus inside it; hand focus back to the
    // rail so the keyboard keeps working.
    const focusInBar =
      selectionBarRef.current?.contains(document.activeElement) ?? false;
    dispatchClipboard({ type: "clear" });
    if (!focusInBar) {
      return;
    }
    // The registry scope has no rail to reveal a card in.
    if (activeItemId && timelineRailRef.current) {
      revealCard({
        rail: timelineRailRef.current,
        id: activeItemId,
        focus: true,
      });
      return;
    }
    timelineRef.current?.focus();
  };

  // Native presentation owns the session. The page also sees focus and blur
  // for focus moves inside the window (WebView2), which must neither clear
  // nor commit a selection.
  const handleWindowSession = useLatestCallback(
    (windowSession: ClipboardWindowSession) => {
      switch (windowSession.type) {
        case "opened":
          startSession();
          // Before that the first history read reports it.
          if (snapshotAppliedRef.current) {
            reportClipsPainted();
          }
          return;
        case "hidden": {
          dropClipsPaintReport();
          const dismissal = clipboardDismissalCopy(
            selection,
            windowSession.reason,
          );
          if (dismissal.type === "copySelection") {
            trackCopy(
              invoke("clipboard_copy_dismissed_selection", {
                format: "original",
                ids: dismissal.ids,
              }),
              dismissal.session,
            );
          }
          prepareNextOpen();
          return;
        }
        default: {
          windowSession satisfies never;
          panic("Unknown clipboard window session event.");
        }
      }
    },
  );

  useExternalSyncEffect(
    () =>
      subscribeDesktopEvent<unknown>({
        event: CLIPBOARD_WINDOW_SESSION_EVENT,
        handler: ({ payload }) => {
          if (!isClipboardWindowSession(payload)) {
            reportDesktopError({
              code: DESKTOP_TELEMETRY_ERROR_CODES.invalidResponse,
              operation: DESKTOP_TELEMETRY_OPERATIONS.clipboardWindowHide,
              window: DESKTOP_TELEMETRY_WINDOWS.clipboard,
            });
            return;
          }
          handleWindowSession(payload);
        },
        onError: (rejection) => {
          reportDesktopError({
            code: DESKTOP_TELEMETRY_ERROR_CODES.eventSubscriptionFailed,
            operation: DESKTOP_TELEMETRY_OPERATIONS.clipboardWindowHide,
            ...rejectionReason(rejection),
            window: DESKTOP_TELEMETRY_WINDOWS.clipboard,
          });
          setError({ message: t("errorUpdateHistory"), source: "operation" });
        },
      }),
    [handleWindowSession, t],
  );

  const copyItemFromEnter = (item: ClipboardItem, shiftKey: boolean) => {
    const format = shiftKey && item.type !== "image" ? "plainText" : "original";
    copyItem(item, format);
  };

  const openEditor = (id: string) => {
    setError((current) => (current?.source === "operation" ? null : current));
    void invoke("clipboard_open_editor", { id }).catch((error: unknown) => {
      reportDesktopError({
        code: DESKTOP_TELEMETRY_ERROR_CODES.invokeFailed,
        detail: describeError(error),
        operation: DESKTOP_TELEMETRY_OPERATIONS.clipboardHistoryUpdate,
        window: DESKTOP_TELEMETRY_WINDOWS.clipboard,
      });
      setError({ message: t("errorUpdateHistory"), source: "operation" });
    });
  };

  const openContextMenu = ({
    anchor,
    event,
    item,
    index,
  }: ClipboardOpenMenuOptions) => {
    event.preventDefault();
    event.stopPropagation();
    const { clientX, clientY } = event;
    contextMenuTriggerRef.current = event.currentTarget;
    setSelectedIndex(index);
    setContextMenu({
      item,
      pastePreview: NO_CLIPBOARD_PASTE_PREVIEW,
      type: "open",
      anchor:
        anchor === "button"
          ? event.currentTarget
          : {
              getBoundingClientRect: () => new DOMRect(clientX, clientY, 0, 0),
            },
    });
  };

  const closeContextMenu = () => {
    setContextMenu({ type: "closed" });
    contextMenuTriggerRef.current?.focus();
  };

  const setContextMenuPastePreview = (pastePreview: ClipboardPastePreview) => {
    setContextMenu((current) =>
      current.type === "closed"
        ? current
        : {
            anchor: current.anchor,
            item: current.item,
            pastePreview,
            type: "open",
          },
    );
  };

  useExternalSyncEffect(() => {
    const itemIds = new Set(snapshot.items.map((item) => item.id));
    const groupIds = new Set(snapshot.groups.map((group) => group.id));
    const cleanups: (() => void)[] = [];

    for (const element of document.querySelectorAll<HTMLElement>(
      CLIPBOARD_CARD_SELECTOR,
    )) {
      const itemId = element.dataset["clipboardId"];
      if (!itemId || !itemIds.has(itemId)) {
        continue;
      }
      cleanups.push(
        draggable({
          element,
          getInitialData: () => ({
            itemId,
            type: CLIPBOARD_ITEM_DRAG_TYPE,
          }),
          onDragStart: () => {
            setDragState({
              itemId,
              target: { type: "none" },
              type: "dragging",
            });
          },
          onDrop: () => setDragState({ type: "idle" }),
          onGenerateDragPreview: ({ location, nativeSetDragImage }) => {
            setCustomNativeDragPreview({
              getOffset: preserveOffsetOnSource({
                element,
                input: location.current.input,
              }),
              nativeSetDragImage,
              render: ({ container }) => {
                const clone = element.cloneNode(true);
                if (!(clone instanceof HTMLElement)) {
                  return;
                }
                const bounds = element.getBoundingClientRect();
                clone.style.height = `${bounds.height}px`;
                clone.style.width = `${bounds.width}px`;
                container.append(clone);
              },
            });
          },
        }),
      );
    }

    for (const element of document.querySelectorAll<HTMLElement>(
      CLIPBOARD_GROUP_DROP_SELECTOR,
    )) {
      const dropId = element.dataset["clipboardGroupId"];
      const groupId = dropId === CLIPBOARD_NO_GROUP_DROP_ID ? null : dropId;
      if (
        groupId === undefined ||
        (groupId !== null && !groupIds.has(groupId))
      ) {
        continue;
      }
      if (groupId !== null) {
        // Chips reorder like workspace view tabs: the closest edge of the
        // chip under the pointer says whether the dragged one lands before
        // or after it.
        cleanups.push(
          draggable({
            element,
            getInitialData: () => ({
              groupId,
              type: CLIPBOARD_GROUP_DRAG_TYPE,
            }),
            onDragStart: () => {
              setDragState({ groupId, over: null, type: "reordering" });
            },
            onDrop: () => setDragState({ type: "idle" }),
          }),
        );
      }
      cleanups.push(
        dropTargetForElements({
          canDrop: ({ source }) =>
            clipboardDraggedItemId(source.data, itemIds) !== null ||
            (groupId !== null &&
              clipboardDraggedGroupId(source.data, groupIds) !== null),
          element,
          getData: ({ input }) =>
            attachClosestEdge(
              {},
              { allowedEdges: ["left", "right"], element, input },
            ),
          onDrag: ({ self, source }) => {
            const draggedGroupId = clipboardDraggedGroupId(
              source.data,
              groupIds,
            );
            if (!draggedGroupId || groupId === null) {
              return;
            }
            const position = toInlineDropPosition(
              extractClosestEdge(self.data),
              clipboardElementDirection(element),
            );
            const over =
              position === null || draggedGroupId === groupId
                ? null
                : { groupId, position };
            // onDrag fires on every pointer move; keep the state identity
            // unless the indicator actually moves.
            setDragState((current) =>
              current.type === "reordering" &&
              current.groupId === draggedGroupId &&
              current.over?.groupId === over?.groupId &&
              current.over?.position === over?.position
                ? current
                : { groupId: draggedGroupId, over, type: "reordering" },
            );
          },
          onDragEnter: ({ source }) => {
            if (clipboardDraggedGroupId(source.data, groupIds)) {
              return;
            }
            const itemId = clipboardDraggedItemId(source.data, itemIds);
            if (!itemId) {
              return;
            }
            setDragState({
              itemId,
              target: { groupId, type: "group" },
              type: "dragging",
            });
          },
          onDragLeave: ({ source }) => {
            const draggedGroupId = clipboardDraggedGroupId(
              source.data,
              groupIds,
            );
            if (draggedGroupId) {
              setDragState({
                groupId: draggedGroupId,
                over: null,
                type: "reordering",
              });
              return;
            }
            const itemId = clipboardDraggedItemId(source.data, itemIds);
            if (!itemId) {
              return;
            }
            setDragState({
              itemId,
              target: { type: "none" },
              type: "dragging",
            });
          },
          onDrop: ({ self, source }) => {
            setDragState({ type: "idle" });
            const draggedGroupId = clipboardDraggedGroupId(
              source.data,
              groupIds,
            );
            if (draggedGroupId) {
              const position = toInlineDropPosition(
                extractClosestEdge(self.data),
                clipboardElementDirection(element),
              );
              const index =
                groupId === null || position === null
                  ? null
                  : clipboardGroupDropIndex({
                      draggedId: draggedGroupId,
                      groups: snapshot.groups,
                      position,
                      targetId: groupId,
                    });
              if (index !== null) {
                applySettingsCommand(
                  clipboardSettingsCommands.moveGroup({
                    id: draggedGroupId,
                    index,
                  }),
                );
              }
              return;
            }
            const itemId = clipboardDraggedItemId(source.data, itemIds);
            if (!itemId) {
              return;
            }
            applySnapshotCommand("clipboard_set_item_group", {
              groupId,
              id: itemId,
            });
          },
        }),
      );
    }

    return () => {
      for (const cleanup of cleanups) {
        cleanup();
      }
    };
  }, [
    activeGroupId,
    applySettingsCommand,
    applySnapshotCommand,
    filterQuery,
    railWindow.end,
    railWindow.start,
    searchOptions,
    snapshot.groups,
    snapshot.items,
  ]);

  const isDropTarget = (groupId: string | null) =>
    dragState.type === "dragging" &&
    dragState.target.type === "group" &&
    dragState.target.groupId === groupId;
  const reorderPosition = (groupId: string) =>
    dragState.type === "reordering" && dragState.over?.groupId === groupId
      ? dragState.over.position
      : null;
  const moveGroup = (groupId: string, step: -1 | 1) => {
    const index = clipboardGroupStepIndex(snapshot.groups, groupId, step);
    if (index !== null) {
      applySettingsCommand(
        clipboardSettingsCommands.moveGroup({ id: groupId, index }),
      );
    }
  };

  const selectIndex = (index: number) => {
    // Mount a virtualized target before focusing it. Deferring focus to a
    // frame would let this selection steal focus after a later ArrowDown.
    flushSync(() => setSelectedIndex(index));
    const item = filteredItems.at(index);
    if (item) {
      revealCard({ rail: timelineRailRef.current, id: item.id, focus: true });
    }
  };
  const handleRailPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== "mouse") {
      return;
    }
    const position = { x: event.clientX, y: event.clientY };
    const moved = clipboardPointerMoved(railPointerRef.current, position);
    railPointerRef.current = position;
    if (!moved || !(event.target instanceof Element)) {
      return;
    }
    const index = event.target.closest<HTMLElement>("[data-clipboard-index]")
      ?.dataset["clipboardIndex"];
    if (index !== undefined) {
      const nextIndex = Number(index);
      const item = filteredItems.at(nextIndex);
      if (!item) {
        return;
      }
      setSelectedIndex(nextIndex);
      revealCard({ rail: event.currentTarget, id: item.id, focus: false });
    }
  };

  const navigate = (direction: "next" | "previous") => {
    const nextIndex = adjacentClipboardIndex(
      activeIndex,
      direction,
      filteredItems.length,
    );
    if (nextIndex === null) {
      return;
    }
    selectIndex(nextIndex);
  };

  const handleControlsKeyDown = (event: KeyboardEvent, target: HTMLElement) => {
    const footer = controlsRef.current;
    const railAction = clipboardControlsKeyAction({
      direction: railDirection,
      key: event.key,
    });
    if (!footer || !railAction) {
      return;
    }
    event.preventDefault();
    const controls = Array.from(
      footer.querySelectorAll<HTMLElement>(
        "button:not([disabled]):not([aria-disabled='true']):not([data-clipboard-scope]):not([data-clipboard-search-options]), a[href], input:not([disabled])",
      ),
    ).filter((control) => !control.closest("[inert]"));
    const control = target.closest<HTMLElement>("button, a, input");
    const index = control ? controls.indexOf(control) : -1;
    const nextIndex = index + (railAction === "next" ? 1 : -1);
    if (nextIndex < 0) {
      return;
    }
    controls.at(nextIndex)?.focus();
  };

  const handleRegistryKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented) {
      return true;
    }
    if (
      event.target instanceof HTMLElement &&
      event.target.closest("[data-registry-controls], [data-registry-results]")
    ) {
      return true;
    }
    return (
      searchSource === "registry" && !(event.target instanceof HTMLInputElement)
    );
  };

  const ScopeIcon = CLIPBOARD_SCOPE_PRESENTATION[searchSource].icon;
  // Scopes are the only thing vertical arrows do, from the rail, the search
  // field, and the footer alike. Focus returns to the search field so typing
  // continues in the new scope without another keystroke.
  const switchScope = (action: "next" | "previous") => {
    const next = adjacentClipboardScope({
      action,
      available: CLIPBOARD_SEARCH_SCOPES,
      current: searchSource,
    });
    if (next !== null) {
      applyScope({ next, focusSearch: false, typedQuery: "held" });
    }
  };
  type ApplyScopeOptions = {
    next: ClipboardSearchScope;
    /** A click hands focus to the field; the keyboard keeps the switcher. */
    focusSearch: boolean;
    /** Text typed to find a clip can name a client: switching scope holds it
     *  until the user asks a registry for it. */
    typedQuery: "held" | "requested";
  };
  const applyScope = ({ next, focusSearch, typedQuery }: ApplyScopeOptions) => {
    setContextMenu({ type: "closed" });
    switch (next) {
      case "clips":
        setSearchSource("clips");
        break;
      case "registry":
        setSearchSource("registry");
        setRegistryQueryHeld(typedQuery === "held");
        break;
      default:
        next satisfies never;
        panic("Unknown clipboard search scope.");
    }
    if (focusSearch) {
      searchInputRef.current?.focus();
    }
  };
  // The pointer path through the scopes: a click steps forward and wraps.
  const cycleScope = () => {
    const index = CLIPBOARD_SEARCH_SCOPES.indexOf(searchSource);
    const next = CLIPBOARD_SEARCH_SCOPES.at(
      (index + 1) % CLIPBOARD_SEARCH_SCOPES.length,
    );
    if (next === undefined) {
      return;
    }
    applyScope({ next, focusSearch: true, typedQuery: "held" });
  };
  const handleSwitcherKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    const action = clipboardScopeKeyAction(event.key);
    if (!action || event.nativeEvent.isComposing) {
      return;
    }
    event.preventDefault();
    switchScope(action);
  };

  const handleKeyDownRef = useLatest((event: KeyboardEvent) => {
    if (dialog.type !== "closed" || welcomeOpen) {
      return;
    }
    const modifiers = {
      altGraphKey: event.getModifierState("AltGraph"),
      altKey: event.altKey,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
    };
    const primaryModifier = hasClipboardPrimaryModifier(modifiers);
    if (
      deletionShown &&
      primaryModifier &&
      !event.shiftKey &&
      event.key.toLocaleLowerCase() === "z" &&
      // A field with text keeps its own undo.
      !(event.target instanceof HTMLInputElement && event.target.value !== "")
    ) {
      event.preventDefault();
      undoDeletion();
      return;
    }
    if (primaryModifier && event.key.toLocaleLowerCase() === "k") {
      event.preventDefault();
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
      return;
    }
    if (handleRegistryKeyDown(event)) {
      return;
    }
    if (primaryModifier) {
      const actionItems = resolveActionItems();
      const quickIndex = quickCopyIndex(event.code, actionItems.length);
      if (quickIndex !== null) {
        event.preventDefault();
        const item = actionItems.at(quickIndex);
        if (item) {
          copyItem(item);
        }
        return;
      }
    }
    if (event.target instanceof HTMLInputElement) {
      const inputKey = {
        dataset: event.target.dataset,
        isComposing: event.isComposing,
        key: event.key,
      };
      if (isClipboardSearchConfirm(inputKey)) {
        event.preventDefault();
      } else if (
        resolveActionItem() &&
        shouldReturnToTimelineFromInput(inputKey)
      ) {
        event.preventDefault();
        selectIndex(activeIndex);
      } else if (
        shouldLeaveClipboardSearch({
          ...inputKey,
          ...modifiers,
          direction: clipboardElementDirection(event.target),
          selectionEnd: event.target.selectionEnd,
          selectionStart: event.target.selectionStart,
          shiftKey: event.shiftKey,
          valueLength: event.target.value.length,
        })
      ) {
        handleControlsKeyDown(event, event.target);
      }
      return;
    }
    if (
      isClipboardCopyShortcut({
        ...modifiers,
        key: event.key,
        shiftKey: event.shiftKey,
      })
    ) {
      const item = resolveActionItem();
      if (item) {
        event.preventDefault();
        copyItem(item);
        return;
      }
    }
    if (
      event.target instanceof HTMLTextAreaElement ||
      event.target instanceof HTMLSelectElement
    ) {
      return;
    }
    const target = event.target instanceof HTMLElement ? event.target : null;
    const cardTrigger = target?.closest("[data-clipboard-card-trigger]");
    const interactiveTarget = target?.closest(
      "button, a, input, textarea, select, [contenteditable='true']",
    );
    // Typing on the scope switcher still reaches the search field; every
    // other key there belongs to the switcher itself.
    const scopeSwitcher = target?.closest("[data-clipboard-scope]");
    if (interactiveTarget && !cardTrigger && !scopeSwitcher) {
      return;
    }
    if (cardTrigger && event.key === " ") {
      return;
    }
    // A typed character reaches the search field whatever produced it, Alt
    // and AltGr included (`€` on Option+2, `@` on Spanish AltGr+2).
    const typed = typedCharacter(event);
    if (typed !== null) {
      event.preventDefault();
      setQuery((currentQuery) => currentQuery + typed);
      setRegistryQueryHeld(false);
      setSelectedIndex(0);
      searchInputRef.current?.focus();
      return;
    }
    if (scopeSwitcher) {
      return;
    }
    const keyAction = clipboardTimelineKeyAction({
      direction: railDirection,
      key: event.key,
    });
    if (keyAction === "focusSearch") {
      event.preventDefault();
      searchInputRef.current?.focus();
      return;
    }
    if (keyAction) {
      event.preventDefault();
      navigate(keyAction);
      return;
    }
    if (event.key === "Enter") {
      // A held Enter can outlive the group dialog that it submitted.
      if (event.repeat) {
        event.preventDefault();
        return;
      }
      const item = resolveActionItem();
      if (item) {
        event.preventDefault();
        copyItemFromEnter(item, event.shiftKey);
      }
      return;
    }
    if (event.key === "Backspace" || event.key === "Delete") {
      const item = resolveActionItem();
      if (item) {
        event.preventDefault();
        deleteItem(item.id);
      }
    }
  });

  const handleEscape = useLatestCallback((event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) {
      return;
    }
    if (
      event.target instanceof HTMLInputElement &&
      isClipboardNameInput(event.target.dataset)
    ) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (contextMenu.type !== "closed") {
      closeContextMenu();
      return;
    }
    if (dialog.type !== "closed") {
      setDialog({ type: "closed" });
      return;
    }
    if (selection.ids.length > 0) {
      clearSelection();
      return;
    }
    requestHide();
  });

  // Claims only the keys this capture listener owns. Overlays (Base UI menus
  // and dialogs) take the first claim on Escape from their own `document`
  // listener, and the window handler below hides the window only when nothing
  // claimed it; stopping Escape here would swallow it whenever focus still
  // sits on an overlay trigger inside the footer.
  const handleKeyDownCapture = useLatestCallback((event: KeyboardEvent) => {
    if (
      dialog.type !== "closed" ||
      welcomeOpen ||
      event.isComposing ||
      !(event.target instanceof HTMLElement) ||
      event.target instanceof HTMLInputElement ||
      !controlsRef.current?.contains(event.target) ||
      !clipboardControlsKeyAction({ direction: railDirection, key: event.key })
    ) {
      return;
    }
    // Keep arrows in the two-row navigation; Enter/Space open the menu.
    event.stopPropagation();
    handleControlsKeyDown(event, event.target);
  });

  useMountEffect(() => {
    const timeline = timelineRef.current;
    if (!timeline) {
      return () => undefined;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      handleKeyDownRef.current(event);
    };
    timeline.addEventListener("keydown", handleKeyDown);
    timeline.addEventListener("keydown", handleKeyDownCapture, true);
    // Bubble after popup handlers, and keep dismissal available when native
    // focus returns to the document body instead of a timeline control.
    window.addEventListener("keydown", handleEscape);
    return () => {
      timeline.removeEventListener("keydown", handleKeyDown);
      timeline.removeEventListener("keydown", handleKeyDownCapture, true);
      window.removeEventListener("keydown", handleEscape);
    };
  });

  const captureActive = snapshot.captureStatus === "active";
  const nextCaptureStatus: ClipboardCaptureStatus = captureActive
    ? "paused"
    : "active";
  const captureActionLabel = captureActive ? t("pause") : t("resume");
  const selectionLabel =
    selection.ids.length === 0
      ? null
      : t("selectionCount", { count: selection.ids.length });
  let persistenceWarningLabel = t("memoryOnly");
  if (snapshot.persistence.status === "deletionOnly") {
    persistenceWarningLabel = t("errorReadHistory");
  }
  const imageCleanupPending =
    snapshot.persistence.status === "encrypted" &&
    snapshot.persistence.imageCleanup === "pendingRetry";
  if (imageCleanupPending) {
    persistenceWarningLabel = t("imageCleanupPending");
  }
  let feedback: ReactNode = null;
  const feedbackMessage =
    appError?.message ?? (copyFailed ? t("errorPaste") : null);
  if (feedbackMessage !== null) {
    feedback = (
      <div
        className="bg-destructive text-destructive-foreground absolute inset-x-0 top-0 z-20 px-5 py-1.5 text-center text-xs"
        role="alert"
      >
        {feedbackMessage}
      </div>
    );
  }

  const windowStyle: ClipboardGroupStyle | undefined = (() => {
    if (windowTint === null) {
      return undefined;
    }
    if (activeGroup === null) {
      return { "--clipboard-window-tint": windowTint };
    }
    return {
      "--clipboard-group-accent": activeGroup.color,
      "--clipboard-window-tint": windowTint,
    };
  })();

  return (
    <div
      className={CLIPBOARD_FRAME_CLASS}
      aria-label={t("timeline")}
      data-active-group={activeGroup ? "" : undefined}
      ref={attachTimeline}
      role="application"
      style={windowStyle}
      tabIndex={-1}
    >
      <ClipboardDialog
        groups={snapshot.groups}
        dialog={dialog}
        onChange={setDialog}
        onCommand={applySnapshotCommand}
        onRetention={setRetention}
        onGroupDialogSubmit={(submitted, close, onFailure) => {
          applySettingsCommand(
            clipboardSettingsCommands.submitGroupDialog(submitted),
            () => {
              if (submitted.type === "deleteGroup") {
                setSelectedGroupId((currentGroupId) =>
                  currentGroupId === submitted.groupId ? null : currentGroupId,
                );
              }
              close();
            },
            onFailure,
          );
        }}
      />
      {contextMenu.type === "closed" ? null : (
        <ClipboardContextMenu
          groupLimit={snapshot.groupLimit}
          groups={snapshot.groups}
          menu={contextMenu}
          onClose={closeContextMenu}
          onCopy={copyItem}
          onCreateGroup={(itemId) =>
            setDialog({
              color: nextGroupColor,
              itemId,
              name: "",
              type: "createGroup",
            })
          }
          onDelete={deleteItem}
          onDuplicate={(id) =>
            applySnapshotCommand("clipboard_duplicate_item", { id })
          }
          onEdit={openEditor}
          onExcludeSourceApp={(id) =>
            applySnapshotCommand("clipboard_exclude_item_source_app", { id })
          }
          onMove={(id, groupId) =>
            applySnapshotCommand("clipboard_set_item_group", { groupId, id })
          }
          onPastePreviewChange={setContextMenuPastePreview}
          sourceAppExclusionLimit={snapshot.sourceAppExclusionLimit}
          sourceAppExclusions={snapshot.sourceAppExclusions}
        />
      )}
      {feedback}
      <RegistrySearch
        query={query}
        composing={searchComposing}
        source={searchSource}
        queryHeld={registryQueryHeld}
        onQueryReleased={() => setRegistryQueryHeld(false)}
        disconnecting={
          dialog.type === "disconnectAccount" ? dialog.step : "idle"
        }
        onDisconnectingChange={(next) =>
          setDialog(
            next === "idle"
              ? { type: "closed" }
              : { type: "disconnectAccount", step: next },
          )
        }
        onConnectAccount={async () => await invoke("open_stella_account")}
        onConnectionFlowChange={(flow) => {
          connectionFlowRef.current = flow;
        }}
        searchInput={searchInputRef}
      >
        {({
          controls,
          results,
          feedback: registryFeedback,
          connectionStatus,
          connectionError,
          connectControl,
          retryConnection,
        }) => (
          <>
            {welcomeOpen ? (
              <ClipboardWelcomeDialog
                onClose={closeWelcome}
                connectionStatus={connectionStatus}
                connectionError={connectionError}
                connectControl={connectControl}
                onRetryConnection={retryConnection}
              />
            ) : null}
            {searchSource === "clips" ? (
              <main className={CLIPBOARD_STAGE_CLASS}>
                {filteredItems.length === 0 ? (
                  <ClipsEmptyState
                    filterQuery={filterQuery}
                    loading={historyLoading}
                    onSearchRegistries={() =>
                      applyScope({
                        next: "registry",
                        focusSearch: true,
                        typedQuery: "requested",
                      })
                    }
                    title={
                      filterQuery || activeGroupId ? emptyStateTitle : null
                    }
                  />
                ) : (
                  <div
                    aria-label={t("timeline")}
                    className={cn(
                      CLIPBOARD_RAIL_CLASS,
                      "clipboard-timeline scrollbar-none overflow-x-auto overscroll-x-none",
                    )}
                    onPointerMove={handleRailPointerMove}
                    onWheel={handleRailWheel}
                    ref={attachTimelineRail}
                    role="list"
                  >
                    {railSpacers.leading > 0 ? (
                      <div
                        aria-hidden="true"
                        className="shrink-0"
                        style={{ width: railSpacers.leading }}
                      />
                    ) : null}
                    {filteredItems
                      // Index-based filtering keeps the callback shape the React
                      // Compiler can memoize; slicing and re-deriving the index here
                      // made it drop the component's manual memoization.
                      .map((item, index) => {
                        if (
                          index < railWindow.start ||
                          index >= railWindow.end
                        ) {
                          return null;
                        }
                        const group = item.groupId
                          ? (groupsById.get(item.groupId) ?? null)
                          : null;
                        const card = (
                          <ClipboardCard
                            active={index === activeIndex}
                            selected={selection.ids.includes(item.id)}
                            onToggleSelection={(id) =>
                              dispatchClipboard({ type: "toggle", id })
                            }
                            ageReferenceTime={ageReferenceTime}
                            dragging={
                              dragState.type === "dragging" &&
                              dragState.itemId === item.id
                            }
                            groupColor={group?.color ?? null}
                            groupName={group?.name ?? null}
                            index={index}
                            item={item}
                            key={item.id}
                            menuOpen={
                              contextMenu.type === "open" &&
                              contextMenu.item.id === item.id
                            }
                            onOpenMenu={openContextMenu}
                            onCopy={copyItem}
                            onRename={(id, name) =>
                              applySnapshotCommand("clipboard_set_item_name", {
                                id,
                                name,
                              })
                            }
                            onSelect={setSelectedIndex}
                            pastePreview={
                              contextMenu.type === "open" &&
                              contextMenu.item.id === item.id
                                ? contextMenu.pastePreview
                                : NO_CLIPBOARD_PASTE_PREVIEW
                            }
                            query={filterQuery}
                            searchOptions={searchOptions}
                            sourceVisual={
                              item.sourceApp?.visualKey
                                ? (sourceAppVisuals.get(
                                    item.sourceApp.visualKey,
                                  ) ?? null)
                                : null
                            }
                          />
                        );
                        return railSpacers.dividerMounted &&
                          index === railDivider?.index ? (
                          <Fragment key={item.id}>
                            <ClipboardRailDivider groupEmpty={index === 0} />
                            {card}
                          </Fragment>
                        ) : (
                          card
                        );
                      })}
                    {railSpacers.trailing > 0 ? (
                      <div
                        aria-hidden="true"
                        className="shrink-0"
                        style={{ width: railSpacers.trailing }}
                      />
                    ) : null}
                  </div>
                )}
              </main>
            ) : (
              results
            )}

            <footer className={CLIPBOARD_CONTROLS_CLASS} ref={controlsRef}>
              <div className="flex shrink-0 items-center gap-0.5">
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <a
                        aria-label="stella"
                        className="text-foreground grid size-11 place-items-center"
                        href={STELLA_WEB_APP_URL}
                        onClick={(event) => {
                          event.preventDefault();
                          void invoke("clipboard_open_stella").catch(
                            (error: unknown) => {
                              reportDesktopError({
                                code: DESKTOP_TELEMETRY_ERROR_CODES.invokeFailed,
                                detail: describeError(error),
                                operation:
                                  DESKTOP_TELEMETRY_OPERATIONS.clipboardExternalOpen,
                                window: DESKTOP_TELEMETRY_WINDOWS.clipboard,
                              });
                              setError({
                                message: t("errorOpenStella"),
                                source: "operation",
                              });
                            },
                          );
                        }}
                      />
                    }
                  >
                    <StellaMark className="size-5" />
                  </TooltipTrigger>
                  <TooltipPopup>stella</TooltipPopup>
                </Tooltip>
                {dictationAvailability === "available" ? (
                  <Button
                    aria-label={tTranscribe("title")}
                    className="size-11 shrink-0 rounded-full"
                    onClick={() => {
                      void invoke("transcribe_open").catch((error: unknown) => {
                        reportDesktopError({
                          code: DESKTOP_TELEMETRY_ERROR_CODES.invokeFailed,
                          detail: describeError(error),
                          operation:
                            DESKTOP_TELEMETRY_OPERATIONS.clipboardExternalOpen,
                          window: DESKTOP_TELEMETRY_WINDOWS.clipboard,
                        });
                        setError({
                          message: t("errorOpenTranscribeRecording"),
                          source: "operation",
                        });
                      });
                    }}
                    size="icon"
                    tooltip={tTranscribe("title")}
                    variant="ghost"
                  >
                    <FileAudioIcon aria-hidden="true" className="size-4" />
                  </Button>
                ) : null}
                {snapshot.captureStatus === "paused" ? (
                  <Button
                    aria-label={t("resume")}
                    className="size-11 shrink-0 rounded-full text-(--option-orange)"
                    onClick={() => {
                      applySettingsCommand(
                        clipboardSettingsCommands.setCaptureStatus("active"),
                      );
                    }}
                    size="icon"
                    title={t("resume")}
                    variant="ghost"
                  >
                    <PauseIcon aria-hidden="true" className="size-4" />
                  </Button>
                ) : null}
                {snapshot.persistence.status === "memoryOnly" ||
                snapshot.persistence.status === "deletionOnly" ||
                imageCleanupPending ? (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <span
                          aria-label={persistenceWarningLabel}
                          className="bg-warning/12 text-warning grid size-7 place-items-center rounded-full"
                          role="status"
                        />
                      }
                    >
                      <ShieldAlertIcon
                        aria-hidden="true"
                        className="size-3.5"
                      />
                    </TooltipTrigger>
                    <TooltipPopup>{persistenceWarningLabel}</TooltipPopup>
                  </Tooltip>
                ) : null}
              </div>

              <InputGroup className={CLIPBOARD_SEARCH_CLASS}>
                <InputGroupAddon className="text-foreground/65">
                  <Button
                    aria-label={t(
                      CLIPBOARD_SCOPE_PRESENTATION[searchSource].label,
                    )}
                    aria-keyshortcuts="ArrowUp ArrowDown"
                    className="ms-1.5"
                    data-clipboard-scope={searchSource}
                    onClick={cycleScope}
                    onKeyDown={handleSwitcherKeyDown}
                    shape="round"
                    tooltip={t(
                      CLIPBOARD_SCOPE_PRESENTATION[searchSource].label,
                    )}
                    variant="plain"
                  >
                    {/* The switcher keeps the search pill's own glyph tone;
                        the plain button draws no chip around it. */}
                    <span className="flex h-8 items-center gap-1 px-1.5">
                      <ScopeIcon aria-hidden="true" className="size-4" />
                      <ChevronsUpDownIcon
                        aria-hidden="true"
                        className="size-3"
                      />
                    </span>
                  </Button>
                </InputGroupAddon>
                <InputGroupInput
                  aria-label={t(
                    CLIPBOARD_SCOPE_PRESENTATION[searchSource].searchLabel,
                  )}
                  aria-describedby={
                    searchSource === "registry" ? "registry-error" : undefined
                  }
                  autoComplete="off"
                  dir="auto"
                  className="clipboard-search-input h-full px-0 text-sm"
                  onChange={(event) => {
                    setQuery(event.target.value);
                    setRegistryQueryHeld(false);
                    if (!event.target.value.trim()) {
                      setSearchSource("clips");
                    }
                    setSelectedIndex(0);
                  }}
                  onCompositionStart={() => setSearchComposing(true)}
                  onCompositionEnd={() => setSearchComposing(false)}
                  placeholder={t(
                    CLIPBOARD_SCOPE_PRESENTATION[searchSource].placeholder,
                  )}
                  ref={searchInputRef}
                  role="searchbox"
                  spellCheck={false}
                  type="text"
                  value={query}
                />
                <InputGroupAddon
                  align="inline-end"
                  className="gap-1 pe-4 [&>kbd]:me-0"
                >
                  <span
                    className={cn(
                      "inline-flex",
                      searchSource !== "clips" && "invisible",
                    )}
                    inert={searchSource !== "clips"}
                  >
                    <Menu>
                      <Tooltip>
                        <MenuTrigger
                          render={
                            <TooltipTrigger
                              render={
                                <Button
                                  aria-label={t("searchOptions")}
                                  data-clipboard-search-options=""
                                  className="relative rounded-full"
                                  data-active={
                                    activeSearchOptionCount > 0 ? "" : undefined
                                  }
                                  size="icon-sm"
                                  variant="ghost"
                                />
                              }
                            />
                          }
                        >
                          <ListFilterIcon
                            aria-hidden="true"
                            className={cn(
                              "size-4",
                              activeSearchOptionCount > 0 && "text-primary",
                            )}
                          />
                          {activeSearchOptionCount > 0 ? (
                            <span
                              aria-hidden="true"
                              className="bg-primary absolute end-1 top-1 size-1.5 rounded-full"
                            />
                          ) : null}
                        </MenuTrigger>
                        <TooltipPopup>{t("searchOptions")}</TooltipPopup>
                      </Tooltip>
                      <MenuPopup
                        align="end"
                        className="w-60"
                        finalFocus={searchInputRef}
                        side="top"
                      >
                        <MenuGroup>
                          <MenuGroupLabel>{t("searchOptions")}</MenuGroupLabel>
                          {CLIPBOARD_SEARCH_OPTION_KEYS.map((key) => (
                            <MenuCheckboxItem
                              checked={searchOptions[key]}
                              className="min-h-11 rounded-xl"
                              key={key}
                              onCheckedChange={(checked) => {
                                setSearchOptions((current) => ({
                                  ...current,
                                  [key]: checked,
                                }));
                                setSelectedIndex(0);
                              }}
                            >
                              {t(SEARCH_OPTION_LABELS[key])}
                            </MenuCheckboxItem>
                          ))}
                        </MenuGroup>
                        {activeSearchOptionCount > 0 ? (
                          <>
                            <MenuSeparator />
                            <MenuItem
                              className="min-h-11 rounded-xl"
                              onClick={() => {
                                setSearchOptions(
                                  DEFAULT_CLIPBOARD_SEARCH_OPTIONS,
                                );
                                setSelectedIndex(0);
                              }}
                            >
                              <RotateCcwIcon />
                              {t("searchOptionsReset")}
                            </MenuItem>
                          </>
                        ) : null}
                      </MenuPopup>
                    </Menu>
                  </span>
                  <kbd className="text-foreground-muted text-3xs me-0 font-mono">
                    {PRIMARY_MODIFIER_LABEL}K
                  </kbd>
                </InputGroupAddon>
              </InputGroup>

              <div className="flex min-w-0 items-center gap-2">
                {/* Mounted before any selection exists, so screen readers
                    announce the first count too. */}
                <span className="sr-only" role="status">
                  {selectionLabel}
                </span>
                {selectionLabel === null ? null : (
                  <div
                    aria-label={selectionLabel}
                    className="bg-foreground/6 flex shrink-0 items-center gap-0.5 rounded-full ps-3"
                    data-clipboard-selection-bar=""
                    ref={selectionBarRef}
                    role="group"
                  >
                    <span
                      aria-hidden="true"
                      className="text-xs font-medium whitespace-nowrap tabular-nums"
                    >
                      {selectionLabel}
                    </span>
                    <Button
                      className="h-11 rounded-full px-3 text-xs"
                      onClick={() => copySelection("original")}
                      variant="ghost"
                    >
                      {t("copySelection")}
                    </Button>
                    <Button
                      className="h-11 rounded-full px-3 text-xs"
                      onClick={clearSelection}
                      variant="ghost"
                    >
                      {t("cancel")}
                    </Button>
                  </div>
                )}
                <span className="sr-only" role="status">
                  {deletionShown ? t("clipDeleted") : null}
                </span>
                {deletionShown ? (
                  <div
                    className="bg-foreground/6 flex shrink-0 items-center gap-0.5 rounded-full ps-3"
                    data-clipboard-deletion-bar=""
                  >
                    <span
                      aria-hidden="true"
                      className="text-xs font-medium whitespace-nowrap"
                    >
                      {t("clipDeleted")}
                    </span>
                    <Button
                      className="h-11 rounded-full px-3 text-xs"
                      onClick={undoDeletion}
                      variant="ghost"
                    >
                      {tAction("undo")}
                    </Button>
                  </div>
                ) : null}
                {controls}
                {registryFeedback}
                <nav
                  aria-hidden={searchSource === "registry"}
                  inert={searchSource === "registry"}
                  aria-label={t("groups")}
                  className={cn(
                    "clipboard-groups-rail border-border flex min-w-0 items-center gap-1 border-s ps-2",
                    searchSource === "registry" && "hidden",
                  )}
                  onFocusCapture={({ target }) => {
                    if (target instanceof HTMLElement) {
                      target.scrollIntoView({
                        block: "nearest",
                        inline: "nearest",
                        behavior: "instant",
                      });
                    }
                  }}
                >
                  <Button
                    aria-pressed={activeGroupId === null}
                    className="h-11 shrink-0 rounded-full px-3 text-xs"
                    data-clipboard-group-id={CLIPBOARD_NO_GROUP_DROP_ID}
                    data-drop-target={isDropTarget(null) ? "" : undefined}
                    onClick={() => {
                      setSelectedGroupId(null);
                      setSelectedIndex(0);
                    }}
                    variant={activeGroupId === null ? "secondary" : "ghost"}
                  >
                    {t("allClips")}
                  </Button>
                  <Button
                    aria-label={t("createGroup")}
                    className="size-11 shrink-0 rounded-full"
                    disabled={snapshot.groups.length >= snapshot.groupLimit}
                    disabledReason={t("groupLimitReached", {
                      max: snapshot.groupLimit,
                    })}
                    onClick={() =>
                      setDialog({
                        color: nextGroupColor,
                        itemId: null,
                        name: "",
                        type: "createGroup",
                      })
                    }
                    size="icon"
                    title={t("createGroup")}
                    variant="ghost"
                  >
                    <FolderPlusIcon aria-hidden="true" className="size-4" />
                  </Button>
                  <div
                    className={cn(
                      "flex min-w-0 flex-1 scrollbar-none items-center gap-1 overflow-x-auto",
                      SCROLL_EDGE_FADE_CLASS,
                    )}
                    data-clipboard-groups-scroller=""
                    onWheel={handleRailWheel}
                    ref={fadeScrollEdges}
                  >
                    {snapshot.groups.map((group, groupIndex) => {
                      const groupStyle: ClipboardGroupStyle = {
                        "--clipboard-group-accent": group.color,
                      };
                      return (
                        <ContextMenu
                          actions={[
                            {
                              icon: <PencilIcon aria-hidden="true" />,
                              label: t("editGroup"),
                              onClick: () =>
                                setDialog({
                                  color: group.color,
                                  groupId: group.id,
                                  name: group.name,
                                  type: "editGroup",
                                }),
                            },
                            {
                              icon: <SmartphoneIcon aria-hidden="true" />,
                              label: t("pinSync.publish"),
                              onClick: () =>
                                setDialog({
                                  type: "publishPins",
                                  groupId: group.id,
                                  groups: snapshot.groups,
                                  revision: snapshot.revision,
                                }),
                            },
                            {
                              disabled: groupIndex === 0,
                              icon: (
                                <ArrowLeftIcon
                                  aria-hidden="true"
                                  className="rtl:rotate-180"
                                />
                              ),
                              label: t("moveGroupEarlier"),
                              onClick: () => moveGroup(group.id, -1),
                              separatorBefore: true,
                            },
                            {
                              disabled:
                                groupIndex === snapshot.groups.length - 1,
                              icon: (
                                <ArrowRightIcon
                                  aria-hidden="true"
                                  className="rtl:rotate-180"
                                />
                              ),
                              label: t("moveGroupLater"),
                              onClick: () => moveGroup(group.id, 1),
                            },
                            {
                              icon: <Trash2Icon aria-hidden="true" />,
                              label: t("deleteGroup"),
                              onClick: () =>
                                setDialog({
                                  groupId: group.id,
                                  groupName: group.name,
                                  mode: "keepClips",
                                  type: "deleteGroup",
                                }),
                              separatorBefore: true,
                              variant: "destructive",
                            },
                          ]}
                          key={group.id}
                        >
                          <Button
                            aria-pressed={activeGroupId === group.id}
                            className="clipboard-group-chip relative h-11 shrink-0 rounded-full px-3 text-xs"
                            data-clipboard-group-id={group.id}
                            data-dragging={
                              dragState.type === "reordering" &&
                              dragState.groupId === group.id
                                ? ""
                                : undefined
                            }
                            data-drop-target={
                              isDropTarget(group.id) ? "" : undefined
                            }
                            data-group-chip=""
                            onClick={() => {
                              setSelectedGroupId(group.id);
                              setSelectedIndex(0);
                            }}
                            style={groupStyle}
                            variant="ghost"
                          >
                            <span
                              aria-hidden="true"
                              className="clipboard-group-chip-dot size-2 shrink-0 rounded-full"
                            />
                            {group.name}
                            <InlineDropIndicator
                              position={reorderPosition(group.id)}
                            />
                          </Button>
                        </ContextMenu>
                      );
                    })}
                  </div>
                </nav>
              </div>
              <div className="flex shrink-0 items-center gap-0.5 justify-self-end">
                <Menu>
                  <MenuTrigger
                    render={
                      <Button
                        aria-label={t("moreOptions")}
                        className={CLIPBOARD_TOOLBAR_BUTTON_CLASS}
                        size="icon"
                        title={t("moreOptions")}
                        variant="ghost"
                      />
                    }
                  >
                    <EllipsisVerticalIcon
                      aria-hidden="true"
                      className="size-4"
                    />
                  </MenuTrigger>
                  <MenuPopup align="end" className="w-60" side="top">
                    <MenuItem
                      className="min-h-11 rounded-xl"
                      onClick={() => {
                        applySettingsCommand(
                          clipboardSettingsCommands.setCaptureStatus(
                            nextCaptureStatus,
                          ),
                        );
                      }}
                    >
                      {captureActive ? <PauseIcon /> : <PlayIcon />}
                      {captureActionLabel}
                    </MenuItem>
                    <MenuSub>
                      <MenuSubTrigger className="min-h-11 rounded-xl">
                        <ClockIcon />
                        {t("retention")}
                      </MenuSubTrigger>
                      <MenuSubPopup className="w-56">
                        <MenuRadioGroup value={snapshot.retention}>
                          {CLIPBOARD_RETENTIONS.map((retention) => (
                            <MenuRadioItem
                              className="min-h-11 rounded-xl"
                              key={retention}
                              onClick={() => {
                                if (
                                  shortensClipboardRetention(
                                    retention,
                                    snapshot.retention,
                                  )
                                ) {
                                  setDialog({
                                    retention,
                                    type: "shortenRetention",
                                  });
                                  return;
                                }
                                setRetention(retention);
                              }}
                              value={retention}
                            >
                              {t(CLIPBOARD_RETENTION_LABEL_KEYS[retention])}
                            </MenuRadioItem>
                          ))}
                        </MenuRadioGroup>
                      </MenuSubPopup>
                    </MenuSub>
                    {snapshot.sourceAppExclusions.length > 0 ? (
                      <MenuSub>
                        <MenuSubTrigger className="min-h-11 rounded-xl">
                          <ShieldAlertIcon />
                          {t("excludedApplications")}
                        </MenuSubTrigger>
                        <MenuSubPopup className="max-h-72 w-64">
                          {snapshot.sourceAppExclusions.map((exclusion) => (
                            <MenuItem
                              className="min-h-11 rounded-xl"
                              key={exclusion.identifier}
                              onClick={() => {
                                applySettingsCommand(
                                  clipboardSettingsCommands.removeSourceAppExclusion(
                                    exclusion.identifier,
                                  ),
                                );
                              }}
                            >
                              <RotateCcwIcon />
                              <TruncatedText>
                                {t.rich("removeSourceAppExclusion", {
                                  bdi: (chunks) => (
                                    <bdi dir="auto">{chunks}</bdi>
                                  ),
                                  source: exclusion.name,
                                })}
                              </TruncatedText>
                            </MenuItem>
                          ))}
                        </MenuSubPopup>
                      </MenuSub>
                    ) : null}
                    <MenuCheckboxItem
                      checked={snapshot.screenCapture === "visible"}
                      className="min-h-11 rounded-xl"
                      onCheckedChange={(checked) => {
                        applySettingsCommand(
                          clipboardSettingsCommands.setScreenCapture(
                            checked ? "visible" : "hidden",
                          ),
                        );
                      }}
                      variant="switch"
                    >
                      <span className="flex items-center gap-2">
                        <VideoIcon />
                        {t("showInRecordings")}
                      </span>
                    </MenuCheckboxItem>
                    <MenuItem
                      className="min-h-11 rounded-xl"
                      onClick={() => setDialog({ type: "receivePins" })}
                    >
                      <SmartphoneIcon />
                      {t("pinSync.receive")}
                    </MenuItem>
                    <MenuItem
                      className="min-h-11 rounded-xl"
                      onClick={() => setDialog({ type: "removePins" })}
                    >
                      <SmartphoneIcon />
                      {t("pinSync.remove")}
                    </MenuItem>
                    <MenuItem
                      className="min-h-11 rounded-xl"
                      disabled={
                        snapshot.items.length === 0 &&
                        snapshot.persistence.status !== "deletionOnly"
                      }
                      onClick={() => {
                        setDialog({ type: "clearHistory" });
                      }}
                      variant="destructive"
                    >
                      <Trash2Icon />
                      {t("clear")}
                    </MenuItem>
                    <MenuSeparator />
                    <MenuItem
                      className="min-h-11 rounded-xl"
                      onClick={() => {
                        setWelcomeDismissed(false);
                        setWelcomeRequested(true);
                      }}
                    >
                      <CircleHelpIcon />
                      {t("welcomeHelp")}
                    </MenuItem>
                  </MenuPopup>
                </Menu>
              </div>
              <Button
                aria-label={t("close")}
                className={CLIPBOARD_TOOLBAR_BUTTON_CLASS}
                onClick={requestHide}
                size="icon"
                title={t("close")}
                variant="ghost"
              >
                <XIcon aria-hidden="true" className="size-4" />
              </Button>
            </footer>
          </>
        )}
      </RegistrySearch>
    </div>
  );
};

export default ClipboardApp;
