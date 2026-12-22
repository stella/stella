import { panic, Result } from "better-result";
import type { NumberFormatOptions } from "use-intl";

import { pushEach } from "@stll/collections";
import type { TextDirection } from "@stll/locales";
import {
  findSearchMatchRanges,
  foldSearchMatchTextWithOffsetsAndOptions,
  foldSearchMatchTextWithOptions,
  hasFoldedSearchMatch,
} from "@stll/text-normalize";
import type {
  FoldedSearchText,
  SearchFoldOptions,
  SearchMatchRange,
} from "@stll/text-normalize";
import { Temporal } from "@stll/time";

import type {
  ClipboardCopyFormat,
  ClipboardItem,
  ClipboardSourceApp,
} from "./clipboard-types";

const CLIPBOARD_SOURCE_TINT_COUNT = 6;

/** What the accent tint is derived from: the page origin, else the app. */
export const clipboardSourceIdentity = (sourceApp: ClipboardSourceApp) =>
  sourceApp.page?.origin ?? sourceApp.identifier ?? sourceApp.name;

/** The page's host for browser copies (without a leading `www.`), else the app. */
export const clipboardSourceLabel = (sourceApp: ClipboardSourceApp) =>
  sourceApp.page ? sourceApp.page.host.replace(/^www\./u, "") : sourceApp.name;

/** The full page URL for browser copies, else the app name. */
export const clipboardSourceTitle = (sourceApp: ClipboardSourceApp) =>
  sourceApp.page?.url ?? sourceApp.name;

export type ClipboardItemLink = { host: string };

/** Past this a clip is a document that happens to hold no spaces, not a link. */
const CLIPBOARD_LINK_MAX_CHARACTERS = 2048;

const CLIPBOARD_LINK_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

const CLIPBOARD_LINK_BARE_HOST_PREFIX = "www.";

/**
 * The link a clip is, or null when it is text that merely contains one: the
 * whole clip has to be the URL, so a paragraph quoting one stays text.
 */
export const clipboardItemLink = (
  item: ClipboardItem,
): ClipboardItemLink | null => {
  if (item.type === "image") {
    return null;
  }
  const text = item.plainText.trim();
  if (
    text.length === 0 ||
    text.length > CLIPBOARD_LINK_MAX_CHARACTERS ||
    /\s/u.test(text)
  ) {
    return null;
  }
  const candidate = text
    .toLowerCase()
    .startsWith(CLIPBOARD_LINK_BARE_HOST_PREFIX)
    ? `https://${text}`
    : text;
  // `URL.canParse` is newer than the oldest supported system WebView.
  const parsed = Result.try(() => new URL(candidate));
  if (!Result.isOk(parsed)) {
    return null;
  }
  const url = parsed.value;
  if (!CLIPBOARD_LINK_PROTOCOLS.has(url.protocol)) {
    return null;
  }
  if (url.protocol === "mailto:") {
    return url.pathname.length === 0 ? null : { host: url.pathname };
  }
  // `www.` on its own, and `www..com`, parse but leave an empty label.
  if (url.hostname.split(".").some((label) => label.length === 0)) {
    return null;
  }
  return { host: url.hostname.replace(/^www\./u, "") };
};

/** The cap the native side holds a clip name to. */
export const MAX_CLIPBOARD_ITEM_NAME_CHARACTERS = 80;

export type ClipboardEditorNameDraft =
  { type: "unchanged"; value: string } | { type: "edited"; value: string };

/** External history updates own the name until the user edits this field. */
export const refreshClipboardEditorName = (
  draft: ClipboardEditorNameDraft,
  name: string | null,
): ClipboardEditorNameDraft =>
  draft.type === "edited" ? draft : { type: "unchanged", value: name ?? "" };

/** Whether stella kept this clip from a dictation rather than a copy. */
export const isClipboardDictation = (item: ClipboardItem) =>
  item.type === "text" && item.origin === "dictation";

/**
 * A long clip's whole size in bytes, or null for any other clip. Its
 * `plainText` is only a preview: it pastes whole but cannot be edited.
 */
export const clipboardLongClipByteSize = (item: ClipboardItem) =>
  item.type === "text" ? (item.fullByteSize ?? null) : null;

/**
 * A byte count as a number to format and its options: the largest decimal
 * unit that keeps it at least 1, with one decimal below 10 ("8.4 MB",
 * "84 kB").
 */
export const clipboardByteSize = (
  bytes: number,
): { options: NumberFormatOptions; value: number } => {
  let unit = "byte";
  let value = bytes;
  // From 999.5 kB the kilobyte count would round up to "1,000 kB".
  if (bytes >= 999_500) {
    unit = "megabyte";
    value = bytes / 1_000_000;
  } else if (bytes >= 1000) {
    unit = "kilobyte";
    value = bytes / 1000;
  }
  return {
    options: {
      maximumFractionDigits: value < 10 ? 1 : 0,
      style: "unit",
      unit,
      unitDisplay: "short",
    },
    value,
  };
};

/**
 * What an unnamed clip is called: a dictation is labelled as one, else the
 * page a browser copy came from, else the host a link points to, else its
 * kind.
 */
export const clipboardUntitledName = (
  item: ClipboardItem,
  kindLabels: { dictation: string; image: string; text: string },
) => {
  if (isClipboardDictation(item)) {
    return kindLabels.dictation;
  }
  const pageLabel = item.sourceApp?.page
    ? clipboardSourceLabel(item.sourceApp)
    : "";
  if (pageLabel) {
    return pageLabel;
  }
  if (item.type === "image") {
    return kindLabels.image;
  }
  return clipboardItemLink(item)?.host ?? kindLabels.text;
};

export const CLIPBOARD_ITEM_DRAG_TYPE =
  "application/x-stella-clipboard-item-id";
export const CLIPBOARD_GROUP_DRAG_TYPE =
  "application/x-stella-clipboard-group-id";

type ClipboardDragData = Record<string | symbol, unknown>;

type ClipboardTextSegment = {
  match: boolean;
  start: number;
  text: string;
};

type ClipboardModifiers = {
  altGraphKey: boolean;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
};

type ClipboardCopyShortcut = ClipboardModifiers & {
  key: string;
  shiftKey: boolean;
};

type ClipboardInputKey = {
  dataset: Readonly<Record<string, string | undefined>>;
  isComposing: boolean;
  key: string;
};

export const isClipboardNameInput = (
  dataset: Readonly<Record<string, string | undefined>>,
) => Object.hasOwn(dataset, "clipboardNameInput");

/**
 * Enter in the search field confirms what was typed: it never copies a clip
 * or closes the window. Copying is a deliberate act on a clip (Enter on a
 * focused card, a click, or the quick-copy shortcut).
 */
export const isClipboardSearchConfirm = ({
  dataset,
  isComposing,
  key,
}: ClipboardInputKey) =>
  !isClipboardNameInput(dataset) && key === "Enter" && !isComposing;

/**
 * ArrowUp in the search field hands focus back to the highlighted card (the
 * rail sits above the search bar). Composition keeps ArrowUp for the IME's
 * candidate list, and a clip name editor keeps its caret.
 */
export const shouldReturnToTimelineFromInput = ({
  dataset,
  isComposing,
  key,
}: ClipboardInputKey) =>
  !isClipboardNameInput(dataset) && key === "ArrowUp" && !isComposing;

type ClipboardSearchArrowKey = ClipboardInputKey &
  ClipboardModifiers & {
    direction: "ltr" | "rtl";
    selectionEnd: number | null;
    selectionStart: number | null;
    shiftKey: boolean;
    valueLength: number;
  };

/**
 * Horizontal arrows leave search only at the corresponding visual edge.
 * Query direction determines the caret edge; the toolbar's direction
 * determines which control receives focus. Modifiers retain native editing.
 */
export const shouldLeaveClipboardSearch = ({
  altGraphKey,
  altKey,
  ctrlKey,
  dataset,
  direction,
  isComposing,
  key,
  metaKey,
  selectionEnd,
  selectionStart,
  shiftKey,
  valueLength,
}: ClipboardSearchArrowKey) => {
  if (key !== "ArrowLeft" && key !== "ArrowRight") {
    return false;
  }
  const edge =
    (key === "ArrowRight") === (direction === "ltr") ? valueLength : 0;
  return (
    !isClipboardNameInput(dataset) &&
    !isComposing &&
    !altGraphKey &&
    !altKey &&
    !ctrlKey &&
    !metaKey &&
    !shiftKey &&
    selectionStart === edge &&
    selectionEnd === edge
  );
};

type ClipboardDirectionalKey = {
  direction: TextDirection;
  key: string;
};

/**
 * Every footer control follows visual order, including the overflow menu
 * trigger after its popup closes. Vertical arrows never move rows: they are
 * scope keys everywhere (see `clipboardScopeKeyAction`).
 */
export const clipboardControlsKeyAction = ({
  direction,
  key,
}: ClipboardDirectionalKey) => {
  switch (key) {
    case "ArrowLeft":
      return direction === "rtl" ? "next" : "previous";
    case "ArrowRight":
      return direction === "rtl" ? "previous" : "next";
    default:
      return null;
  }
};

export const CLIPBOARD_SEARCH_SCOPES = ["clips", "registry"] as const;
export type ClipboardSearchScope = (typeof CLIPBOARD_SEARCH_SCOPES)[number];

/**
 * The clips that copy, quick-copy, delete and ArrowUp act on. Only the clips
 * scope shows the history rail; every other scope owns the search field's
 * keys, so a keystroke there can never act on a clip the user cannot see.
 */
export const clipboardActionItems = <Item>(
  scope: ClipboardSearchScope,
  items: readonly Item[],
): readonly Item[] => (scope === "clips" ? items : []);

/**
 * Vertical arrows step through the search scopes from wherever focus is; the
 * rail and the footer keep only the horizontal arrows.
 */
export const clipboardScopeKeyAction = (key: string) => {
  switch (key) {
    case "ArrowDown":
      return "next";
    case "ArrowUp":
      return "previous";
    default:
      return null;
  }
};

/** The neighbouring scope, or null at either end of the list (no wrap). */
export const adjacentClipboardScope = ({
  action,
  available,
  current,
}: {
  action: "next" | "previous";
  available: readonly ClipboardSearchScope[];
  current: ClipboardSearchScope;
}): ClipboardSearchScope | null => {
  const index = available.indexOf(current);
  const nextIndex = index + (action === "next" ? 1 : -1);
  if (index === -1 || nextIndex < 0 || nextIndex >= available.length) {
    return null;
  }
  return available.at(nextIndex) ?? null;
};

/**
 * Command, or Control on Windows and Linux. Alt disqualifies the combination:
 * AltGr reports as Ctrl+Alt there, so a layout that produces a character with
 * AltGr (`@` on AltGr+2, `ć` on AltGr+C) would otherwise fire a shortcut
 * instead of typing.
 */
export const hasClipboardPrimaryModifier = ({
  altGraphKey,
  altKey,
  ctrlKey,
  metaKey,
}: ClipboardModifiers) => (metaKey || ctrlKey) && !altKey && !altGraphKey;

export const isClipboardCopyShortcut = (shortcut: ClipboardCopyShortcut) =>
  hasClipboardPrimaryModifier(shortcut) &&
  !shortcut.shiftKey &&
  shortcut.key.toLocaleLowerCase() === "c";

/**
 * The horizontal arrows follow the rail's visual order, not a fixed side: an
 * RTL rail runs right-to-left, so ArrowLeft advances and ArrowRight goes back.
 */
export const clipboardTimelineKeyAction = ({
  direction,
  key,
}: ClipboardDirectionalKey) => {
  if (key === "ArrowDown") {
    return "focusSearch";
  }
  const forward = direction === "rtl" ? "ArrowLeft" : "ArrowRight";
  if (key === forward) {
    return "next";
  }
  const backward = direction === "rtl" ? "ArrowRight" : "ArrowLeft";
  if (key === backward) {
    return "previous";
  }
  return null;
};

export const clipboardDraggedItemId = (
  data: ClipboardDragData,
  itemIds: ReadonlySet<string>,
) => {
  if (data["type"] !== CLIPBOARD_ITEM_DRAG_TYPE) {
    return null;
  }
  const itemId = data["itemId"];
  return typeof itemId === "string" && itemIds.has(itemId) ? itemId : null;
};

export const clipboardDraggedGroupId = (
  data: ClipboardDragData,
  groupIds: ReadonlySet<string>,
) => {
  if (data["type"] !== CLIPBOARD_GROUP_DRAG_TYPE) {
    return null;
  }
  const groupId = data["groupId"];
  return typeof groupId === "string" && groupIds.has(groupId) ? groupId : null;
};

/**
 * How the search field matches, set from its options menu. By default every
 * word of the query must occur somewhere, ignoring case and accents.
 */
export type ClipboardSearchOptions = {
  /** The query must occur as typed, as one phrase, not word by word. */
  exactPhrase: boolean;
  matchCase: boolean;
  matchDiacritics: boolean;
  wholeWords: boolean;
};

export const CLIPBOARD_SEARCH_OPTION_KEYS = [
  "exactPhrase",
  "wholeWords",
  "matchCase",
  "matchDiacritics",
] as const satisfies readonly (keyof ClipboardSearchOptions)[];

export const DEFAULT_CLIPBOARD_SEARCH_OPTIONS = {
  exactPhrase: false,
  matchCase: false,
  matchDiacritics: false,
  wholeWords: false,
} as const satisfies ClipboardSearchOptions;

export const activeClipboardSearchOptionCount = (
  options: ClipboardSearchOptions,
) => CLIPBOARD_SEARCH_OPTION_KEYS.filter((key) => options[key]).length;

/** Folded text caches hold one entry per fold the options can select. */
const clipboardFoldKey = ({ matchCase, matchDiacritics }: SearchFoldOptions) =>
  `${matchCase === true ? "case" : "anycase"}:${matchDiacritics === true ? "marks" : "nomarks"}`;

/**
 * Deduplicated folded query terms, longest first so overlapping terms match
 * whole; an exact phrase is a single term. The whole query is folded before
 * splitting because compatibility decomposition can itself produce
 * whitespace (NBSP).
 */
const clipboardQueryTerms = (
  query: string,
  options: ClipboardSearchOptions,
) => {
  const folded = foldSearchMatchTextWithOptions(query, options);
  const normalizedTerms = options.exactPhrase
    ? [folded.trim()].filter(Boolean)
    : folded.split(/\s+/u).filter(Boolean);
  return Array.from(new Set(normalizedTerms)).sort(
    (left, right) => right.length - left.length,
  );
};

export const highlightClipboardText = (
  text: string,
  query: string,
  options: ClipboardSearchOptions = DEFAULT_CLIPBOARD_SEARCH_OPTIONS,
) => {
  const terms = clipboardQueryTerms(query, options);
  if (terms.length === 0) {
    return [{ match: false, start: 0, text }] satisfies ClipboardTextSegment[];
  }

  const foldedText = foldSearchMatchTextWithOffsetsAndOptions(text, options);
  const ranges: SearchMatchRange[] = [];
  for (const term of terms) {
    pushEach(ranges, findSearchMatchRanges(foldedText, term, options));
  }
  // Same start prefers the longer term; a range starting inside an already
  // highlighted one is dropped.
  ranges.sort(
    (left, right) => left.start - right.start || right.end - left.end,
  );
  const segments: ClipboardTextSegment[] = [];
  let cursor = 0;
  for (const range of ranges) {
    if (range.start < cursor) {
      continue;
    }
    if (range.start > cursor) {
      segments.push({
        match: false,
        start: cursor,
        text: text.slice(cursor, range.start),
      });
    }
    segments.push({
      match: true,
      start: range.start,
      text: text.slice(range.start, range.end),
    });
    cursor = range.end;
  }
  if (cursor < text.length) {
    segments.push({ match: false, start: cursor, text: text.slice(cursor) });
  }
  return segments;
};

// The card preview clamps at eight lines of roughly forty characters; a first
// match past either budget would be clipped out of view.
const SEARCH_PREVIEW_PREFIX_CHARACTERS = 96;
const SEARCH_PREVIEW_PREFIX_LINES = 4;
/** Context kept ahead of a distant first match. */
const SEARCH_PREVIEW_LEAD_CHARACTERS = 24;

/**
 * The clamped preview shows ~320 characters at most; text past this budget can
 * never become visible, while rendering a full 64 KiB clip into every card
 * (one highlight span per match) made search repaints crawl.
 */
export const CLIPBOARD_CARD_PREVIEW_MAX_CHARACTERS = 1000;

/**
 * What a clip's card shows while a paste format control is highlighted. Only a
 * formatted clip looks different pasted as plain text, so only it previews.
 */
export type ClipboardPastePreview =
  { type: "none" } | { itemId: string; type: "plainText" };

export const NO_CLIPBOARD_PASTE_PREVIEW = {
  type: "none",
} as const satisfies ClipboardPastePreview;

/** The preview that highlighting `format` for `item` asks its card for. */
export const clipboardPastePreview = (
  item: ClipboardItem,
  format: ClipboardCopyFormat,
): ClipboardPastePreview => {
  switch (format) {
    case "original":
      return NO_CLIPBOARD_PASTE_PREVIEW;
    case "plainText":
      return item.type === "formattedText"
        ? { itemId: item.id, type: "plainText" }
        : NO_CLIPBOARD_PASTE_PREVIEW;
    default: {
      format satisfies never;
      return panic(`Unknown clipboard copy format: ${String(format)}`);
    }
  }
};

const previewsAsPlainText = (
  preview: ClipboardPastePreview,
  itemId: string,
) => {
  switch (preview.type) {
    case "none":
      return false;
    case "plainText":
      return preview.itemId === itemId;
    default: {
      preview satisfies never;
      return panic("Unknown clipboard paste preview.");
    }
  }
};

/**
 * The format a card renders `item` in, given the previews its controls hold.
 * A preview for another clip, or for a clip without formatting, changes nothing.
 */
export const clipboardCardRenderFormat = (
  item: ClipboardItem,
  previews: readonly ClipboardPastePreview[],
): ClipboardCopyFormat =>
  item.type === "formattedText" &&
  previews.some((preview) => previewsAsPlainText(preview, item.id))
    ? "plainText"
    : "original";

export type ClipboardSearchPreview = { text: string; truncated: boolean };

type ClipboardSearchPreviewSource = {
  name?: string | null;
  plainText?: string;
};

/**
 * Folding a 64 KiB clip character by character is the expensive step of the
 * windowed preview, and every rendered card repeats it per query change.
 * Keyed weakly by the item object: a snapshot replaces its items wholesale,
 * so stale entries fall away with the old snapshot.
 */
const foldedPlainTextCache = new WeakMap<
  ClipboardSearchPreviewSource,
  Map<string, FoldedSearchText>
>();

const foldedPlainText = (
  item: ClipboardSearchPreviewSource,
  options: SearchFoldOptions,
) => {
  const key = clipboardFoldKey(options);
  const folds =
    foldedPlainTextCache.get(item) ?? new Map<string, FoldedSearchText>();
  const cached = folds.get(key);
  if (cached) {
    return cached;
  }
  const folded = foldSearchMatchTextWithOffsetsAndOptions(
    item.plainText ?? "",
    options,
  );
  folds.set(key, folded);
  foldedPlainTextCache.set(item, folds);
  return folded;
};

/**
 * Text to render for a searched clip: the full text while the first match
 * falls inside the clamped preview, otherwise a window that starts one word
 * boundary ahead of the first match so the highlighted hit is visible.
 */
export const clipboardSearchPreviewText = (
  item: ClipboardSearchPreviewSource,
  query: string,
  options: ClipboardSearchOptions = DEFAULT_CLIPBOARD_SEARCH_OPTIONS,
): ClipboardSearchPreview => {
  const text = item.plainText ?? "";
  const cap = (value: string) =>
    value.slice(0, CLIPBOARD_CARD_PREVIEW_MAX_CHARACTERS);
  const terms = clipboardQueryTerms(query, options);
  if (terms.length === 0) {
    return { text: cap(text), truncated: false };
  }
  const foldedText = foldedPlainText(item, options);
  let matchIndex = -1;
  for (const term of terms) {
    const first = findSearchMatchRanges(foldedText, term, {
      ...options,
      maxMatches: 1,
    }).at(0);
    if (first && (matchIndex === -1 || first.start < matchIndex)) {
      matchIndex = first.start;
    }
  }
  if (matchIndex === -1) {
    return { text: cap(text), truncated: false };
  }
  if (matchIndex <= SEARCH_PREVIEW_PREFIX_CHARACTERS) {
    let prefixLines = 0;
    for (let index = 0; index < matchIndex; index += 1) {
      if (text[index] === "\n") {
        prefixLines += 1;
      }
    }
    if (prefixLines < SEARCH_PREVIEW_PREFIX_LINES) {
      return { text: cap(text), truncated: false };
    }
  }
  // Start at the match's line when it is short enough, otherwise at the first
  // word boundary inside the lead window; without one the fragment of a long
  // word is dropped and the preview starts at the match itself.
  const lineStart = text.lastIndexOf("\n", matchIndex - 1) + 1;
  let start = lineStart;
  if (matchIndex - lineStart > SEARCH_PREVIEW_LEAD_CHARACTERS) {
    const windowStart = matchIndex - SEARCH_PREVIEW_LEAD_CHARACTERS;
    const boundary = text.slice(windowStart, matchIndex).search(/\s\S/u);
    start = boundary === -1 ? matchIndex : windowStart + boundary + 1;
  }
  return { text: cap(text.slice(start).trimStart()), truncated: true };
};

export const clipboardSourceTintIndex = (sourceIdentity: string | null) => {
  if (!sourceIdentity) {
    return null;
  }
  let hash = 0;
  for (const character of sourceIdentity) {
    hash = (hash * 131 + (character.codePointAt(0) ?? 0)) % 2_147_483_647;
  }
  return hash % CLIPBOARD_SOURCE_TINT_COUNT;
};

/**
 * The divider a split rail draws before the card at `index`, and the room it
 * takes: its width plus the gap after it (and, before the first card, the
 * empty-group line beside it).
 */
export type ClipboardRailDivider = { advance: number; index: number };

type ClipboardRailWindowOptions = {
  activeIndex: number;
  /** The divider of a split rail; none on a plain one. */
  divider?: ClipboardRailDivider | null;
  itemCount: number;
  overscan: number;
  /** Distance scrolled from the rail's inline start, in either direction. */
  scrollOffset: number;
  /** Card width plus the gap that follows it. */
  stride: number;
  /** 0 before the rail has been measured. */
  viewportWidth: number;
};

/** Half-open index range `[start, end)` of cards to keep mounted. */
export type ClipboardRailWindow = { end: number; start: number };

type ClipboardRailScrollDeltaOptions = {
  cardEnd: number;
  cardStart: number;
  viewportEnd: number;
  viewportStart: number;
};

export const clipboardRailScrollDelta = ({
  cardEnd,
  cardStart,
  viewportEnd,
  viewportStart,
}: ClipboardRailScrollDeltaOptions) => {
  if (cardStart < viewportStart) {
    return cardStart - viewportStart;
  }
  if (cardEnd > viewportEnd) {
    return cardEnd - viewportEnd;
  }
  return 0;
};

/** `WheelEvent.deltaMode` values; the DOM constants are not exported. */
const WHEEL_DELTA_LINE = 1;
const WHEEL_DELTA_PAGE = 2;

/** CSS pixels one wheel line stands for, matching the root font size. */
const WHEEL_LINE_PIXELS = 16;

type ClipboardRailWheelDeltaOptions = {
  deltaMode: number;
  deltaX: number;
  deltaY: number;
  direction: "ltr" | "rtl";
  /** Distance of one page in `DOM_DELTA_PAGE` mode: the rail's width. */
  pageWidth: number;
};

/**
 * Horizontal distance in CSS pixels a wheel event moves a rail that only
 * scrolls horizontally. A mouse wheel reports vertical motion, which the
 * browser has nowhere to apply on such a rail; mapping it onto the rail's
 * axis lets the wheel advance toward the rail's end (a negative `scrollLeft`
 * in RTL). A gesture that already carries horizontal motion (trackpad,
 * shift-wheel) is left to the browser. Line and page deltas are converted to
 * pixels, since `scrollBy` takes pixels whatever the event's unit.
 */
export const clipboardRailWheelDelta = ({
  deltaMode,
  deltaX,
  deltaY,
  direction,
  pageWidth,
}: ClipboardRailWheelDeltaOptions) => {
  if (deltaX !== 0) {
    return 0;
  }
  const pixels = deltaY * wheelUnitPixels(deltaMode, pageWidth);
  return direction === "rtl" ? -pixels : pixels;
};

const wheelUnitPixels = (deltaMode: number, pageWidth: number) => {
  if (deltaMode === WHEEL_DELTA_LINE) {
    return WHEEL_LINE_PIXELS;
  }
  if (deltaMode === WHEEL_DELTA_PAGE) {
    return pageWidth;
  }
  return 1;
};

const UNMEASURED_VISIBLE_CARDS = 8;

/**
 * Cards mounted for a horizontal rail: always the ones intersecting the
 * viewport (from `scrollOffset`) plus `overscan` on each side, so pointer
 * scrolling never reveals an unmounted region. The range is extended to
 * include the active card when it sits outside the viewport (keyboard jump,
 * focus after reopen) so it stays in the DOM for focus and scroll-into-view.
 */
export const clipboardRailWindow = ({
  activeIndex,
  divider = null,
  itemCount,
  overscan,
  scrollOffset,
  stride,
  viewportWidth,
}: ClipboardRailWindowOptions): ClipboardRailWindow => {
  if (itemCount === 0) {
    return { end: 0, start: 0 };
  }
  const visible =
    viewportWidth > 0
      ? Math.ceil(viewportWidth / stride) + 1
      : UNMEASURED_VISIBLE_CARDS;
  const offset = Math.max(0, scrollOffset);
  // Past the divider every card sits `advance` further along.
  const dividerStart = divider === null ? Infinity : divider.index * stride;
  const viewportStart =
    divider === null || offset < dividerStart
      ? Math.floor(offset / stride)
      : divider.index +
        Math.floor(
          Math.max(0, offset - dividerStart - divider.advance) / stride,
        );
  const active = Math.min(Math.max(0, activeIndex), itemCount - 1);
  const start = Math.min(viewportStart, active);
  const end = Math.max(viewportStart + visible, active + 1);
  return {
    end: Math.min(itemCount, end + overscan),
    start: Math.max(0, start - overscan),
  };
};

/**
 * The space a virtualized rail keeps for what it does not mount: before the
 * first mounted card and after the last, each without the gap that follows
 * it. The divider is mounted with the card it precedes; otherwise its room
 * joins the spacer on its side.
 */
export const clipboardRailSpacers = ({
  divider = null,
  gap,
  itemCount,
  stride,
  window,
}: {
  divider?: ClipboardRailDivider | null;
  gap: number;
  itemCount: number;
  stride: number;
  window: ClipboardRailWindow;
}) => {
  const dividerMounted =
    divider !== null &&
    divider.index >= window.start &&
    divider.index < window.end;
  const before =
    window.start * stride +
    (divider !== null && divider.index < window.start ? divider.advance : 0);
  const after =
    (itemCount - window.end) * stride +
    (divider !== null && divider.index >= window.end ? divider.advance : 0);
  return {
    dividerMounted,
    leading: before > 0 ? before - gap : 0,
    trailing: after > 0 ? after - gap : 0,
  };
};

/**
 * What the rail shows. With a group selected and a search typed, the
 * group's own matches come first and every other match follows after a
 * divider at `dividerIndex`, so the rest stays in reach without clearing the
 * group. Without a group or a search, or when nothing outside the group
 * matches, the rail is not split and `dividerIndex` is null.
 */
type ClipboardRailItems = {
  dividerIndex: number | null;
  items: readonly ClipboardItem[];
};

export const clipboardRailItems = (
  items: readonly ClipboardItem[],
  query: string,
  groupId: string | null,
  options: ClipboardSearchOptions = DEFAULT_CLIPBOARD_SEARCH_OPTIONS,
): ClipboardRailItems => {
  const inGroup = filterClipboardItems(items, query, groupId, options);
  if (groupId === null || clipboardQueryTerms(query, options).length === 0) {
    return { dividerIndex: null, items: inGroup };
  }
  const inGroupIds = new Set(inGroup.map((item) => item.id));
  const others = filterClipboardItems(items, query, null, options).filter(
    (item) => item.groupId !== groupId && !inGroupIds.has(item.id),
  );
  if (others.length === 0) {
    return { dividerIndex: null, items: inGroup };
  }
  return { dividerIndex: inGroup.length, items: [...inGroup, ...others] };
};

/**
 * The filter runs on every keystroke over every clip; folding megabytes of
 * history each time dominated search latency. Keyed weakly by the item
 * object: a snapshot replaces its items wholesale, so stale entries fall away
 * with the old snapshot, and an item's text only changes via a new snapshot.
 */
const searchableTextCache = new WeakMap<ClipboardItem, Map<string, string>>();

const clipboardSearchableText = (
  item: ClipboardItem,
  options: SearchFoldOptions,
) => {
  const key = clipboardFoldKey(options);
  const folds = searchableTextCache.get(item) ?? new Map<string, string>();
  const cached = folds.get(key);
  if (cached !== undefined) {
    return cached;
  }
  const searchableText = foldSearchMatchTextWithOptions(
    `${item.name ?? ""}\n${item.type === "image" ? (item.imageText ?? "") : item.plainText}`,
    options,
  );
  folds.set(key, searchableText);
  searchableTextCache.set(item, folds);
  return searchableText;
};

export const filterClipboardItems = (
  items: readonly ClipboardItem[],
  query: string,
  groupId: string | null = null,
  options: ClipboardSearchOptions = DEFAULT_CLIPBOARD_SEARCH_OPTIONS,
) => {
  // The timeline follows recency; a group keeps the order clips were added
  // in, so copying a clip again never reshuffles the group.
  const groupedItems = groupId
    ? items
        .filter((item) => item.groupId === groupId)
        .sort((left, right) =>
          (right.groupedAt ?? right.copiedAt).localeCompare(
            left.groupedAt ?? left.copiedAt,
          ),
        )
    : items;
  const terms = clipboardQueryTerms(query, options);
  if (terms.length === 0) {
    return groupedItems;
  }
  return groupedItems.filter((item) => {
    const searchableText = clipboardSearchableText(item, options);
    return terms.every((term) =>
      hasFoldedSearchMatch(searchableText, term, options),
    );
  });
};

/** The selected place, and the clip held there once history changed. */
export type ClipboardCursor = { id: string | null; index: number };

/** Where the cursor is in `items`: on its clip, or at its place without one. */
export const clipboardCursorIndex = (
  { id, index }: ClipboardCursor,
  items: readonly ClipboardItem[],
) => {
  const held = id === null ? -1 : items.findIndex((item) => item.id === id);
  return held === -1 ? Math.min(index, Math.max(0, items.length - 1)) : held;
};

type ClipboardHeldCursorOptions = {
  cursor: ClipboardCursor;
  items: readonly ClipboardItem[];
  searching: boolean;
};

/**
 * Holds the cursor on its clip before history changes, so a copy arriving or a
 * picture turning up in the results never hands Enter or Delete another one. At
 * the start of the unsearched timeline it stays first, on the newest copy.
 */
export const clipboardHeldCursor = ({
  cursor,
  items,
  searching,
}: ClipboardHeldCursorOptions): ClipboardCursor => {
  const index = clipboardCursorIndex(cursor, items);
  return {
    id: index === 0 && !searching ? null : (items.at(index)?.id ?? null),
    index,
  };
};

export type ClipboardPointerPosition = {
  x: number;
  y: number;
};

/**
 * Browsers replay a pointer move at the unchanged viewport position after a
 * scroll so hover state follows the content; only a pointer that actually
 * moved may change the selection, or arrow-key scrolling would hand it back to
 * the card that slid under the cursor. The first event after (re)opening only
 * seeds the position: a pointer resting over the rail has not moved either.
 *
 * Positions come from the event's client coordinates. Screen coordinates would
 * read the same under a scroll, but a window server that does not tell a client
 * where it sits on screen (Wayland, and headless WebKit) reports them as a
 * constant, which would freeze the selection instead.
 */
export const clipboardPointerMoved = (
  previous: ClipboardPointerPosition | null,
  current: ClipboardPointerPosition,
) =>
  previous !== null && (previous.x !== current.x || previous.y !== current.y);

export const adjacentClipboardIndex = (
  currentIndex: number,
  direction: "next" | "previous",
  itemCount: number,
) => {
  if (itemCount === 0) {
    return null;
  }
  const offset = direction === "next" ? 1 : -1;
  const nextIndex = currentIndex + offset;
  return nextIndex < 0 || nextIndex >= itemCount ? null : nextIndex;
};

/**
 * Quick copy slots follow the physical digit row (`event.code`), not the
 * produced character: layouts such as Czech or French put symbols on the
 * unshifted digit keys, so `event.key` would never be a digit there.
 */
export const quickCopyIndex = (code: string, itemCount: number) => {
  const match = /^(?:Digit|Numpad)([1-9])$/u.exec(code);
  if (!match) {
    return null;
  }
  const index = Number(match[1]) - 1;
  return index < itemCount ? index : null;
};

export const formatClipboardAge = (
  copiedAt: string,
  now = Temporal.Now.instant().epochMilliseconds,
) => {
  const elapsedSeconds = Math.max(
    0,
    Math.floor(
      (now - Temporal.Instant.from(copiedAt).epochMilliseconds) / 1000,
    ),
  );
  if (elapsedSeconds < 60) {
    return { type: "lessThan", unit: "minute", value: 1 } as const;
  }
  if (elapsedSeconds < 5 * 60) {
    return { type: "lessThan", unit: "minute", value: 5 } as const;
  }
  if (elapsedSeconds < 15 * 60) {
    return { type: "lessThan", unit: "minute", value: 15 } as const;
  }
  if (elapsedSeconds < 30 * 60) {
    return { type: "lessThan", unit: "minute", value: 30 } as const;
  }
  if (elapsedSeconds < 60 * 60) {
    return { type: "lessThan", unit: "hour", value: 1 } as const;
  }
  if (elapsedSeconds < 3 * 60 * 60) {
    return { type: "lessThan", unit: "hour", value: 3 } as const;
  }
  if (elapsedSeconds < 6 * 60 * 60) {
    return { type: "lessThan", unit: "hour", value: 6 } as const;
  }
  if (elapsedSeconds < 12 * 60 * 60) {
    return { type: "lessThan", unit: "hour", value: 12 } as const;
  }
  if (elapsedSeconds < 24 * 60 * 60) {
    return { type: "lessThan", unit: "day", value: 1 } as const;
  }
  return {
    type: "elapsed",
    unit: "day",
    value: Math.floor(elapsedSeconds / (24 * 60 * 60)),
  } as const;
};
