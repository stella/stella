import { describe, expect, test } from "bun:test";

import {
  activeClipboardSearchOptionCount,
  adjacentClipboardIndex,
  adjacentClipboardScope,
  CLIPBOARD_CARD_PREVIEW_MAX_CHARACTERS,
  CLIPBOARD_GROUP_DRAG_TYPE,
  CLIPBOARD_ITEM_DRAG_TYPE,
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
  clipboardRailScrollDelta,
  clipboardRailWheelDelta,
  clipboardRailWindow,
  clipboardScopeKeyAction,
  clipboardSearchPreviewText,
  clipboardSourceTintIndex,
  clipboardTimelineKeyAction,
  clipboardUntitledName,
  DEFAULT_CLIPBOARD_SEARCH_OPTIONS,
  filterClipboardItems,
  formatClipboardAge,
  hasClipboardPrimaryModifier,
  highlightClipboardText,
  isClipboardCopyShortcut,
  isClipboardDictation,
  isClipboardNameInput,
  isClipboardSearchConfirm,
  NO_CLIPBOARD_PASTE_PREVIEW,
  quickCopyIndex,
  refreshClipboardEditorName,
  shouldLeaveClipboardSearch,
  shouldReturnToTimelineFromInput,
} from "../src/clipboard/clipboard-logic";
import type { ClipboardSearchOptions } from "../src/clipboard/clipboard-logic";
import type {
  ClipboardCopyFormat,
  ClipboardItem,
} from "../src/clipboard/clipboard-types";

const TEXT_ITEM = {
  copiedAt: "2026-08-23T10:00:00Z",
  groupId: null,
  groupedAt: null,
  id: "one",
  name: "Acquisition draft",
  plainText: "Share purchase agreement",
  sourceApp: null,
  type: "text",
} satisfies ClipboardItem;

const FORMATTED_ITEM = {
  copiedAt: "2026-08-23T10:01:00Z",
  groupId: null,
  groupedAt: null,
  html: "<strong>Closing date</strong>",
  id: "two",
  name: null,
  plainText: "Closing date",
  sourceApp: null,
  type: "formattedText",
} satisfies ClipboardItem;

const IMAGE_ITEM = {
  byteSize: 245_760,
  copiedAt: "2026-08-23T10:02:00Z",
  groupId: null,
  groupedAt: null,
  height: 720,
  id: "three",
  name: "Hearing exhibit",
  sourceApp: null,
  type: "image",
  width: 1280,
} satisfies ClipboardItem;

const ITEMS = [TEXT_ITEM, FORMATTED_ITEM, IMAGE_ITEM] satisfies ClipboardItem[];

describe("clipboardDraggedItemId", () => {
  const itemIds = new Set(["one", "two"]);

  test("accepts a known stella clipboard item", () => {
    expect(
      clipboardDraggedItemId(
        { itemId: "one", type: CLIPBOARD_ITEM_DRAG_TYPE },
        itemIds,
      ),
    ).toBe("one");
  });

  test("rejects data from another drag source", () => {
    expect(
      clipboardDraggedItemId({ itemId: "one", type: "other" }, itemIds),
    ).toBeNull();
  });

  test("rejects stale clipboard items", () => {
    expect(
      clipboardDraggedItemId(
        {
          itemId: "not-a-history-item",
          type: CLIPBOARD_ITEM_DRAG_TYPE,
        },
        itemIds,
      ),
    ).toBeNull();
  });
});

describe("clipboardDraggedGroupId", () => {
  const groupIds = new Set(["research", "templates"]);

  test("accepts a known group chip", () => {
    expect(
      clipboardDraggedGroupId(
        { groupId: "research", type: CLIPBOARD_GROUP_DRAG_TYPE },
        groupIds,
      ),
    ).toBe("research");
  });

  test("rejects a dragged clip", () => {
    expect(
      clipboardDraggedGroupId(
        { groupId: "research", type: CLIPBOARD_ITEM_DRAG_TYPE },
        groupIds,
      ),
    ).toBeNull();
  });

  test("rejects a deleted group", () => {
    expect(
      clipboardDraggedGroupId(
        { groupId: "gone", type: CLIPBOARD_GROUP_DRAG_TYPE },
        groupIds,
      ),
    ).toBeNull();
  });
});

describe("clipboard search highlighting", () => {
  test("highlights every query term without changing the original text", () => {
    const text = "Share PURCHASE agreement and purchase price";
    const segments = highlightClipboardText(text, "purchase share");

    expect(segments.filter((segment) => segment.match)).toEqual([
      { match: true, start: 0, text: "Share" },
      { match: true, start: 6, text: "PURCHASE" },
      { match: true, start: 29, text: "purchase" },
    ]);
    expect(segments.map((segment) => segment.text).join("")).toBe(text);
  });

  test("treats punctuation in a query as literal text", () => {
    expect(highlightClipboardText("Price (net) + VAT", "(net) +")).toEqual([
      { match: false, start: 0, text: "Price " },
      { match: true, start: 6, text: "(net)" },
      { match: false, start: 11, text: " " },
      { match: true, start: 12, text: "+" },
      { match: false, start: 13, text: " VAT" },
    ]);
  });

  test("returns one plain segment when the query is empty", () => {
    expect(highlightClipboardText("Closing date", "  ")).toEqual([
      { match: false, start: 0, text: "Closing date" },
    ]);
  });
});

describe("clipboardSearchPreviewText", () => {
  test("keeps the full text when the first match is near the start", () => {
    const text = "Purchase price is payable at closing.";
    expect(clipboardSearchPreviewText({ plainText: text }, "closing")).toEqual({
      text,
      start: 0,
    });
  });

  test("windows a distant match to a word boundary with leading context", () => {
    const text = `${"lorem ipsum dolor sit amet ".repeat(8)}indemnity cap applies`;
    const preview = clipboardSearchPreviewText(
      { plainText: text },
      "indemnity",
    );

    expect(preview.start).toBeGreaterThan(0);
    expect(preview.text.startsWith("ipsum dolor sit amet indemnity cap")).toBe(
      true,
    );
  });

  test("windows a match hidden below the clamped line count", () => {
    const text = `a\nb\nc\nd\ne\nf\ng\nh\ni\nfinal clause`;
    const preview = clipboardSearchPreviewText({ plainText: text }, "clause");

    expect(preview.start).toBeGreaterThan(0);
    expect(preview.text.startsWith("final clause")).toBe(true);
  });

  test("keeps the full text when only the clip name matched", () => {
    const text = "Body without the term.";
    expect(
      clipboardSearchPreviewText({ plainText: text }, "acquisition"),
    ).toEqual({
      text,
      start: 0,
    });
  });

  test("matches case-insensitively when windowing", () => {
    const text = `${"x".repeat(200)} INDEMNITY tail`;
    const preview = clipboardSearchPreviewText(
      { plainText: text },
      "indemnity",
    );

    expect(preview.start).toBeGreaterThan(0);
    expect(preview.text.startsWith("INDEMNITY tail")).toBe(true);
  });

  test("caps the preview past what the clamped card can show", () => {
    const text = `intro clause ${"filler ".repeat(20_000)}`;

    expect(
      clipboardSearchPreviewText({ plainText: text }, "clause").text,
    ).toHaveLength(CLIPBOARD_CARD_PREVIEW_MAX_CHARACTERS);
    expect(
      clipboardSearchPreviewText({ plainText: text }, "").text,
    ).toHaveLength(CLIPBOARD_CARD_PREVIEW_MAX_CHARACTERS);
  });

  test("caps a windowed distant match", () => {
    const text = `${"filler ".repeat(100)}indemnity ${"tail ".repeat(20_000)}`;
    const preview = clipboardSearchPreviewText(
      { plainText: text },
      "indemnity",
    );

    expect(preview.start).toBeGreaterThan(0);
    expect(preview.text).toHaveLength(CLIPBOARD_CARD_PREVIEW_MAX_CHARACTERS);
    expect(preview.text).toContain("indemnity");
  });

  test("windows to a match found across diacritics", () => {
    const text = `${"x".repeat(200)} rozsudek o čerpání úvěru`;
    const preview = clipboardSearchPreviewText({ plainText: text }, "cerpani");

    expect(preview.start).toBeGreaterThan(0);
    expect(preview.text).toContain("čerpání");
  });
});

describe("diacritic-insensitive search", () => {
  const ACCENTED_ITEM = {
    copiedAt: "2026-08-23T10:02:00Z",
    groupId: null,
    groupedAt: null,
    id: "three",
    name: null,
    plainText: "Návrh čerpání, Uherské Hradiště",
    sourceApp: null,
    type: "text",
  } satisfies ClipboardItem;

  test("a plain query matches accented text and vice versa", () => {
    expect(filterClipboardItems([ACCENTED_ITEM], "cerpani hradiste")).toEqual([
      ACCENTED_ITEM,
    ]);
    expect(
      filterClipboardItems(
        [{ ...ACCENTED_ITEM, plainText: "soud ve Wrocławi" }],
        "wroclawi",
      ),
    ).toHaveLength(1);
    expect(filterClipboardItems([TEXT_ITEM], "půrchase")).toEqual([TEXT_ITEM]);
    expect(filterClipboardItems([TEXT_ITEM], "puerchase")).toEqual([]);
  });

  test("highlights the accented original for a plain query", () => {
    expect(highlightClipboardText("Návrh čerpání", "cerpani")).toEqual([
      { match: false, start: 0, text: "Návrh " },
      { match: true, start: 6, text: "čerpání" },
    ]);
  });
});

describe("clipboard search options", () => {
  const ENTITY_ITEM = {
    copiedAt: "2026-08-23T10:03:00Z",
    groupId: null,
    groupedAt: null,
    id: "four",
    name: null,
    plainText: "ČEP, smlouva číslo 1444/2, Praha 4",
    sourceApp: null,
    type: "text",
  } satisfies ClipboardItem;
  const PREFIX_ITEM = {
    ...ENTITY_ITEM,
    id: "five",
    plainText: "Čepec dodavatele, Praha",
  } satisfies ClipboardItem;
  const items = [ENTITY_ITEM, PREFIX_ITEM];
  const search = (query: string, options: Partial<ClipboardSearchOptions>) =>
    filterClipboardItems(items, query, null, {
      ...DEFAULT_CLIPBOARD_SEARCH_OPTIONS,
      ...options,
    }).map(({ id }) => id);

  test("an exact phrase needs the words together and in order", () => {
    expect(search("praha čep", {})).toEqual(["four", "five"]);
    expect(search("praha čep", { exactPhrase: true })).toEqual([]);
    expect(search("číslo 1444", { exactPhrase: true })).toEqual(["four"]);
  });

  test("whole words drops a match inside a longer word", () => {
    expect(search("čep", { wholeWords: true })).toEqual(["four"]);
    expect(search("čep praha", { wholeWords: true })).toEqual(["four"]);
  });

  test("match case and match diacritics narrow the folds", () => {
    expect(search("čep", { matchCase: true })).toEqual([]);
    expect(search("ČEP", { matchCase: true })).toEqual(["four"]);
    expect(search("cep", { matchDiacritics: true })).toEqual([]);
    expect(search("čep", { matchDiacritics: true })).toEqual(["four", "five"]);
  });

  test("switching options re-folds a cached clip", () => {
    expect(search("cep", {})).toEqual(["four", "five"]);
    expect(search("cep", { matchDiacritics: true })).toEqual([]);
    expect(search("cep", {})).toEqual(["four", "five"]);
  });

  test("highlights and previews follow the options", () => {
    const options = {
      ...DEFAULT_CLIPBOARD_SEARCH_OPTIONS,
      wholeWords: true,
    };
    expect(
      highlightClipboardText("Čepec ČEP", "čep", options).filter(
        ({ match }) => match,
      ),
    ).toEqual([{ match: true, start: 6, text: "ČEP" }]);
    const plainText = `${"čepec ".repeat(30)}ČEP`;
    expect(clipboardSearchPreviewText({ plainText }, "čep", options)).toEqual({
      text: `${"čepec ".repeat(3)}ČEP`,
      start: "čepec ".length * 27,
    });
  });

  test("counts the active options for the toggle badge", () => {
    expect(
      activeClipboardSearchOptionCount(DEFAULT_CLIPBOARD_SEARCH_OPTIONS),
    ).toBe(0);
    expect(
      activeClipboardSearchOptionCount({
        ...DEFAULT_CLIPBOARD_SEARCH_OPTIONS,
        matchCase: true,
        wholeWords: true,
      }),
    ).toBe(2);
  });
});

describe("clipboardHeldCursor", () => {
  const items = [TEXT_ITEM, FORMATTED_ITEM];
  const held = (index: number, searching: boolean) =>
    clipboardHeldCursor({ cursor: { id: null, index }, items, searching });

  test("keeps the selected clip when another one appears before it", () => {
    const next = [IMAGE_ITEM, ...items];
    expect(clipboardCursorIndex(held(0, true), next)).toBe(1);
    expect(clipboardCursorIndex(held(1, true), next)).toBe(2);
    expect(clipboardCursorIndex(held(1, false), next)).toBe(2);
  });

  test("keeps the newest copy selected at the start of the timeline", () => {
    expect(clipboardCursorIndex(held(0, false), [IMAGE_ITEM, ...items])).toBe(
      0,
    );
  });

  test("keeps the place of a clip that is gone", () => {
    const next = [TEXT_ITEM, IMAGE_ITEM];
    expect(clipboardCursorIndex(held(1, false), next)).toBe(1);
    expect(clipboardCursorIndex(held(1, false), [TEXT_ITEM])).toBe(0);
  });
});

describe("filterClipboardItems", () => {
  test("matches every search term without case sensitivity", () => {
    expect(filterClipboardItems(ITEMS, "PURCHASE share")).toEqual([TEXT_ITEM]);
  });

  test("matches an editable clip name", () => {
    expect(filterClipboardItems(ITEMS, "acquisition draft")).toEqual([
      TEXT_ITEM,
    ]);
  });

  test("finds an image by name without treating it as text", () => {
    expect(filterClipboardItems(ITEMS, "hearing exhibit")).toEqual([
      IMAGE_ITEM,
    ]);
    expect(filterClipboardItems(ITEMS, "purchase")).not.toContain(IMAGE_ITEM);
  });

  test("finds an image by the words in it", () => {
    const read = { ...IMAGE_ITEM, imageText: "Smlouva o dílo\n1 250 Kč" };
    expect(filterClipboardItems([TEXT_ITEM, read], "dilo hearing")).toEqual([
      read,
    ]);
    expect(filterClipboardItems([IMAGE_ITEM], "dilo")).toEqual([]);
  });

  test("preserves the source order for an empty query", () => {
    expect(filterClipboardItems(ITEMS, "  ")).toBe(ITEMS);
  });

  test("limits results to the selected group before searching", () => {
    const groupedItem = { ...TEXT_ITEM, groupId: "research" };
    const grouped = [groupedItem, FORMATTED_ITEM];

    expect(filterClipboardItems(grouped, "", "research")).toEqual([
      groupedItem,
    ]);
  });

  test("orders a group by when clips joined it, not by recency", () => {
    // Copied most recently, but added to the group first.
    const joinedFirst = {
      ...TEXT_ITEM,
      copiedAt: "2026-08-25T10:00:00Z",
      groupId: "research",
      groupedAt: "2026-08-20T10:00:00Z",
      id: "joined-first",
    };
    const joinedLast = {
      ...FORMATTED_ITEM,
      copiedAt: "2026-08-21T10:00:00Z",
      groupId: "research",
      groupedAt: "2026-08-24T10:00:00Z",
      id: "joined-last",
    };
    // Grouped before join times were recorded: its copy time stands in.
    const legacy = {
      ...TEXT_ITEM,
      copiedAt: "2026-08-22T10:00:00Z",
      groupId: "research",
      id: "legacy",
    };

    expect(
      filterClipboardItems([joinedFirst, legacy, joinedLast], "", "research"),
    ).toEqual([joinedLast, legacy, joinedFirst]);
    expect(filterClipboardItems([joinedFirst, joinedLast], "")).toEqual([
      joinedFirst,
      joinedLast,
    ]);
  });
});

test("source apps receive a stable tint from the bounded palette", () => {
  const sourceApps = [
    "com.apple.Safari",
    "com.microsoft.Word",
    "Code.exe",
    "firefox.exe",
  ];

  for (const sourceApp of sourceApps) {
    const tint = clipboardSourceTintIndex(sourceApp);
    expect(tint).toBeGreaterThanOrEqual(0);
    expect(tint).toBeLessThan(6);
    expect(clipboardSourceTintIndex(sourceApp)).toBe(tint);
  }
  expect(clipboardSourceTintIndex(null)).toBeNull();
});

describe("keyboard indexes", () => {
  test("timeline arrows navigate horizontally and Arrow Down focuses search", () => {
    const ltr = (key: string) =>
      clipboardTimelineKeyAction({ direction: "ltr", key });
    expect(ltr("ArrowLeft")).toBe("previous");
    expect(ltr("ArrowRight")).toBe("next");
    expect(ltr("ArrowDown")).toBe("focusSearch");
    expect(ltr("ArrowUp")).toBeNull();
  });

  test("ArrowUp in search returns focus to the timeline", () => {
    expect(
      shouldReturnToTimelineFromInput({
        dataset: {},
        isComposing: false,
        key: "ArrowUp",
      }),
    ).toBe(true);
    expect(
      shouldReturnToTimelineFromInput({
        dataset: {},
        isComposing: true,
        key: "ArrowUp",
      }),
    ).toBe(false);
    expect(
      shouldReturnToTimelineFromInput({
        dataset: { clipboardNameInput: "" },
        isComposing: false,
        key: "ArrowUp",
      }),
    ).toBe(false);
  });

  test("timeline arrows follow the rail's direction under RTL", () => {
    const rtl = (key: string) =>
      clipboardTimelineKeyAction({ direction: "rtl", key });
    expect(rtl("ArrowLeft")).toBe("next");
    expect(rtl("ArrowRight")).toBe("previous");
    expect(rtl("ArrowDown")).toBe("focusSearch");
    expect(rtl("ArrowUp")).toBeNull();
  });

  test("footer arrows follow visual order and ignore vertical keys", () => {
    const ltr = (key: string) =>
      clipboardControlsKeyAction({ direction: "ltr", key });
    expect(ltr("ArrowLeft")).toBe("previous");
    expect(ltr("ArrowRight")).toBe("next");
    expect(ltr("ArrowUp")).toBeNull();
    expect(ltr("ArrowDown")).toBeNull();
    expect(ltr("Enter")).toBeNull();

    const rtl = (key: string) =>
      clipboardControlsKeyAction({ direction: "rtl", key });
    expect(rtl("ArrowLeft")).toBe("next");
    expect(rtl("ArrowRight")).toBe("previous");
  });

  test("vertical arrows step through the available scopes without wrapping", () => {
    expect(clipboardScopeKeyAction("ArrowDown")).toBe("next");
    expect(clipboardScopeKeyAction("ArrowUp")).toBe("previous");
    expect(clipboardScopeKeyAction("ArrowLeft")).toBeNull();

    const all = ["clips", "registry"] as const;
    expect(
      adjacentClipboardScope({
        action: "next",
        available: all,
        current: "clips",
      }),
    ).toBe("registry");
    expect(
      adjacentClipboardScope({
        action: "next",
        available: all,
        current: "registry",
      }),
    ).toBeNull();
    expect(
      adjacentClipboardScope({
        action: "previous",
        available: all,
        current: "clips",
      }),
    ).toBeNull();
    expect(
      adjacentClipboardScope({
        action: "previous",
        available: all,
        current: "registry",
      }),
    ).toBe("clips");
  });

  test("timeline navigation has no target beyond either edge", () => {
    expect(adjacentClipboardIndex(0, "next", 2)).toBe(1);
    expect(adjacentClipboardIndex(1, "next", 2)).toBeNull();
    expect(adjacentClipboardIndex(1, "previous", 2)).toBe(0);
    expect(adjacentClipboardIndex(0, "previous", 2)).toBeNull();
    expect(adjacentClipboardIndex(0, "next", 0)).toBeNull();
  });

  test("a pointer move replayed after a scroll does not count as movement", () => {
    expect(clipboardPointerMoved(null, { x: 10, y: 20 })).toBe(false);
    expect(clipboardPointerMoved({ x: 10, y: 20 }, { x: 10, y: 20 })).toBe(
      false,
    );
    expect(clipboardPointerMoved({ x: 10, y: 20 }, { x: 11, y: 20 })).toBe(
      true,
    );
  });

  test("quick copy follows the physical digit key, not the layout's character", () => {
    expect(quickCopyIndex("Digit2", 2)).toBe(1);
    expect(quickCopyIndex("Numpad1", 2)).toBe(0);
    expect(quickCopyIndex("Digit3", 2)).toBeNull();
    expect(quickCopyIndex("Digit0", 10)).toBeNull();
    // Czech layout: the key labelled 2 produces "ě" and the key labelled 1 "+".
    expect(quickCopyIndex("ě", 10)).toBeNull();
    expect(quickCopyIndex("+", 10)).toBeNull();
    expect(quickCopyIndex("2", 10)).toBeNull();
  });

  test("AltGr never counts as the primary modifier", () => {
    // Windows and Linux report AltGr as Ctrl+Alt; Spanish AltGr+2 types "@".
    expect(
      hasClipboardPrimaryModifier({
        altGraphKey: true,
        altKey: true,
        ctrlKey: true,
        metaKey: false,
      }),
    ).toBe(false);
    expect(
      hasClipboardPrimaryModifier({
        altGraphKey: true,
        altKey: false,
        ctrlKey: true,
        metaKey: false,
      }),
    ).toBe(false);
    expect(
      hasClipboardPrimaryModifier({
        altGraphKey: false,
        altKey: false,
        ctrlKey: true,
        metaKey: false,
      }),
    ).toBe(true);
    expect(
      hasClipboardPrimaryModifier({
        altGraphKey: false,
        altKey: false,
        ctrlKey: false,
        metaKey: true,
      }),
    ).toBe(true);
  });

  test("copy ignores an AltGr character key", () => {
    // Polish layout: AltGr+C types "ć".
    expect(
      isClipboardCopyShortcut({
        altGraphKey: true,
        altKey: true,
        ctrlKey: true,
        key: "c",
        metaKey: false,
        shiftKey: false,
      }),
    ).toBe(false);
  });

  test("copy accepts either platform primary modifier", () => {
    expect(
      isClipboardCopyShortcut({
        altGraphKey: false,
        altKey: false,
        ctrlKey: false,
        key: "c",
        metaKey: true,
        shiftKey: false,
      }),
    ).toBe(true);
    expect(
      isClipboardCopyShortcut({
        altGraphKey: false,
        altKey: false,
        ctrlKey: true,
        key: "C",
        metaKey: false,
        shiftKey: false,
      }),
    ).toBe(true);
  });

  test("copy does not consume modified variants", () => {
    expect(
      isClipboardCopyShortcut({
        altGraphKey: false,
        altKey: false,
        ctrlKey: false,
        key: "c",
        metaKey: false,
        shiftKey: false,
      }),
    ).toBe(false);
    expect(
      isClipboardCopyShortcut({
        altGraphKey: false,
        altKey: false,
        ctrlKey: true,
        key: "c",
        metaKey: false,
        shiftKey: true,
      }),
    ).toBe(false);
  });
});

describe("clipboard input keyboard handling", () => {
  test("recognizes a clip name editor from its data attribute", () => {
    expect(isClipboardNameInput({ clipboardNameInput: "" })).toBe(true);
    expect(isClipboardNameInput({})).toBe(false);
  });

  test("Enter in a clip name editor is not a search confirm", () => {
    expect(
      isClipboardSearchConfirm({
        dataset: { clipboardNameInput: "" },
        isComposing: false,
        key: "Enter",
      }),
    ).toBe(false);
  });

  test("Enter in search only confirms, unless an input method is composing", () => {
    expect(
      isClipboardSearchConfirm({
        dataset: {},
        isComposing: false,
        key: "Enter",
      }),
    ).toBe(true);
    expect(
      isClipboardSearchConfirm({
        dataset: {},
        isComposing: true,
        key: "Enter",
      }),
    ).toBe(false);
  });

  test("only the clips scope lets search-field keys act on a clip", () => {
    const items = [TEXT_ITEM];
    expect(clipboardActionItems("clips", items)).toEqual(items);
    // Registry scope hides the rail: Enter there must never copy and close
    // on a clip, even before the registry results arrive.
    expect(clipboardActionItems("registry", items)).toEqual([]);
  });

  test("ArrowRight leaves search for the groups only from the end of the text", () => {
    const atEnd = {
      altGraphKey: false,
      altKey: false,
      ctrlKey: false,
      dataset: {},
      direction: "ltr" as const,
      isComposing: false,
      key: "ArrowRight",
      metaKey: false,
      selectionEnd: 3,
      selectionStart: 3,
      shiftKey: false,
      valueLength: 3,
    };
    expect(shouldLeaveClipboardSearch(atEnd)).toBe(true);
    expect(
      shouldLeaveClipboardSearch({
        ...atEnd,
        selectionEnd: 0,
        selectionStart: 0,
        valueLength: 0,
      }),
    ).toBe(true);
    expect(shouldLeaveClipboardSearch({ ...atEnd, selectionStart: 2 })).toBe(
      false,
    );
    expect(
      shouldLeaveClipboardSearch({
        ...atEnd,
        selectionEnd: 1,
        selectionStart: 1,
      }),
    ).toBe(false);
    expect(shouldLeaveClipboardSearch({ ...atEnd, isComposing: true })).toBe(
      false,
    );
    expect(shouldLeaveClipboardSearch({ ...atEnd, key: "ArrowLeft" })).toBe(
      false,
    );
    expect(
      shouldLeaveClipboardSearch({
        ...atEnd,
        key: "ArrowLeft",
        selectionEnd: 0,
        selectionStart: 0,
      }),
    ).toBe(true);
    expect(
      shouldLeaveClipboardSearch({
        ...atEnd,
        dataset: { clipboardNameInput: "" },
      }),
    ).toBe(false);
  });

  test("a modified ArrowRight keeps the platform's caret and selection gestures", () => {
    const atEnd = {
      altGraphKey: false,
      altKey: false,
      ctrlKey: false,
      dataset: {},
      direction: "ltr" as const,
      isComposing: false,
      key: "ArrowRight",
      metaKey: false,
      selectionEnd: 3,
      selectionStart: 3,
      shiftKey: false,
      valueLength: 3,
    };
    for (const modifier of [
      "altGraphKey",
      "altKey",
      "ctrlKey",
      "metaKey",
      "shiftKey",
    ] as const) {
      expect(shouldLeaveClipboardSearch({ ...atEnd, [modifier]: true })).toBe(
        false,
      );
    }
  });

  test("an RTL query puts the field's right edge at the start of the text", () => {
    const rtl = {
      altGraphKey: false,
      altKey: false,
      ctrlKey: false,
      dataset: {},
      direction: "rtl" as const,
      isComposing: false,
      key: "ArrowRight",
      metaKey: false,
      selectionEnd: 0,
      selectionStart: 0,
      shiftKey: false,
      valueLength: 3,
    };
    expect(shouldLeaveClipboardSearch(rtl)).toBe(true);
    expect(
      shouldLeaveClipboardSearch({
        ...rtl,
        selectionEnd: 3,
        selectionStart: 3,
      }),
    ).toBe(false);
    expect(shouldLeaveClipboardSearch({ ...rtl, selectionEnd: 3 })).toBe(false);
    expect(
      shouldLeaveClipboardSearch({
        ...rtl,
        key: "ArrowLeft",
        selectionEnd: 3,
        selectionStart: 3,
      }),
    ).toBe(true);
  });
});

describe("clipboardRailWindow", () => {
  const base = { overscan: 2, stride: 100, viewportWidth: 450 };

  test("mounts only the cards intersecting the viewport plus overscan", () => {
    expect(
      clipboardRailWindow({
        ...base,
        activeIndex: 0,
        itemCount: 500,
        scrollOffset: 0,
      }),
    ).toEqual({ end: 8, start: 0 });
    expect(
      clipboardRailWindow({
        ...base,
        activeIndex: 250,
        itemCount: 500,
        scrollOffset: 25_000,
      }),
    ).toEqual({ end: 258, start: 248 });
  });

  test("keeps the active card mounted when it is outside the viewport", () => {
    const window = clipboardRailWindow({
      ...base,
      activeIndex: 499,
      itemCount: 500,
      scrollOffset: 0,
    });
    // The viewport is at the head while the selection is at the tail, so the
    // window spans both; the point is that neither is left unmounted.
    expect(window.start).toBe(0);
    expect(window.end).toBe(500);
  });

  test("always mounts the viewport and the active card", () => {
    // The viewport range must stay mounted for every scroll offset, otherwise
    // pointer scrolling reveals an unmounted (blank) region of the rail.
    for (let scrollOffset = 0; scrollOffset <= 50_000; scrollOffset += 731) {
      for (const activeIndex of [0, 1, 7, 8, 9, 250, 498, 499, 900]) {
        const window = clipboardRailWindow({
          ...base,
          activeIndex,
          itemCount: 500,
          scrollOffset,
        });
        expect(window.start).toBeGreaterThanOrEqual(0);
        expect(window.end).toBeLessThanOrEqual(500);

        const firstVisible = Math.floor(scrollOffset / base.stride);
        const lastVisible = Math.min(
          499,
          firstVisible + Math.ceil(base.viewportWidth / base.stride),
        );
        expect(window.start).toBeLessThanOrEqual(firstVisible);
        expect(window.end).toBeGreaterThan(lastVisible);

        const active = Math.min(activeIndex, 499);
        expect(active).toBeGreaterThanOrEqual(window.start);
        expect(active).toBeLessThan(window.end);
      }
    }
  });

  test("stays bounded to the viewport when the selection is in view", () => {
    // Pointer scroll keeps the hovered card selected, so the common case keeps
    // a small window even in a large history.
    const window = clipboardRailWindow({
      ...base,
      activeIndex: 251,
      itemCount: 500,
      scrollOffset: 25_000,
    });
    expect(window.end - window.start).toBeLessThanOrEqual(6 + 2 * 2);
  });

  test("renders a default window before the rail is measured", () => {
    expect(
      clipboardRailWindow({
        activeIndex: 0,
        itemCount: 3,
        overscan: 2,
        scrollOffset: 0,
        stride: 100,
        viewportWidth: 0,
      }),
    ).toEqual({ end: 3, start: 0 });
  });
});

describe("clipboardRailScrollDelta", () => {
  test("does not move a fully visible keyboard target", () => {
    expect(
      clipboardRailScrollDelta({
        cardEnd: 650,
        cardStart: 400,
        viewportEnd: 1000,
        viewportStart: 0,
      }),
    ).toBe(0);
  });

  test("moves only far enough to reveal a target beyond either edge", () => {
    expect(
      clipboardRailScrollDelta({
        cardEnd: 200,
        cardStart: -50,
        viewportEnd: 1000,
        viewportStart: 0,
      }),
    ).toBe(-50);
    expect(
      clipboardRailScrollDelta({
        cardEnd: 1050,
        cardStart: 800,
        viewportEnd: 1000,
        viewportStart: 0,
      }),
    ).toBe(50);
  });
});

describe("clipboardRailWheelDelta", () => {
  const pixelWheel = { deltaMode: 0, deltaX: 0, pageWidth: 1000 };

  test("maps a vertical wheel onto the rail's axis toward its end", () => {
    expect(
      clipboardRailWheelDelta({ ...pixelWheel, deltaY: 120, direction: "ltr" }),
    ).toBe(120);
    expect(
      clipboardRailWheelDelta({ ...pixelWheel, deltaY: 120, direction: "rtl" }),
    ).toBe(-120);
    expect(
      clipboardRailWheelDelta({
        ...pixelWheel,
        deltaY: -120,
        direction: "ltr",
      }),
    ).toBe(-120);
  });

  test("converts line and page deltas to pixels", () => {
    expect(
      clipboardRailWheelDelta({
        ...pixelWheel,
        deltaMode: 1,
        deltaY: 3,
        direction: "ltr",
      }),
    ).toBe(48);
    expect(
      clipboardRailWheelDelta({
        ...pixelWheel,
        deltaMode: 2,
        deltaY: 1,
        direction: "rtl",
      }),
    ).toBe(-1000);
  });

  test("leaves a gesture with horizontal motion to the browser", () => {
    for (const direction of ["ltr", "rtl"] as const) {
      expect(
        clipboardRailWheelDelta({
          ...pixelWheel,
          deltaX: 40,
          deltaY: 120,
          direction,
        }),
      ).toBe(0);
      expect(
        clipboardRailWheelDelta({
          ...pixelWheel,
          deltaX: -1,
          deltaY: 0,
          direction,
        }),
      ).toBe(0);
    }
  });
});

test("formatClipboardAge uses stable low-noise buckets", () => {
  const now = new Date("2026-08-23T10:02:30Z").getTime();
  expect(formatClipboardAge("2026-08-23T10:02:00Z", now)).toEqual({
    type: "lessThan",
    unit: "minute",
    value: 1,
  });
  expect(formatClipboardAge("2026-08-23T08:02:30Z", now)).toEqual({
    type: "lessThan",
    unit: "hour",
    value: 3,
  });
  expect(formatClipboardAge("2026-08-20T08:02:30Z", now)).toEqual({
    type: "elapsed",
    unit: "day",
    value: 3,
  });
});

describe("clipboardItemLink", () => {
  const linkOf = (plainText: string) =>
    clipboardItemLink({ ...TEXT_ITEM, plainText });

  test("reads https, http and www clips", () => {
    expect(linkOf("https://example.com/deal")).toEqual({ host: "example.com" });
    expect(linkOf("http://docs.example.co.uk/a?b=1")?.host).toBe(
      "docs.example.co.uk",
    );
    expect(linkOf("www.example.com/deal")).toEqual({ host: "example.com" });
  });

  test("reads a mailto clip as its address", () => {
    expect(linkOf("mailto:counsel@example.com")).toEqual({
      host: "counsel@example.com",
    });
  });

  test("ignores scheme case and surrounding whitespace", () => {
    expect(linkOf("  HTTPS://Example.com  ")).toEqual({ host: "example.com" });
  });

  test("keeps text that merely contains a link as text", () => {
    expect(linkOf("See https://example.com for the filing")).toBeNull();
    expect(linkOf("https://example.com\nhttps://example.org")).toBeNull();
  });

  test("rejects a clip longer than the link cap", () => {
    expect(linkOf(`https://example.com/${"a".repeat(2048)}`)).toBeNull();
  });

  test("rejects a clip that is not a link", () => {
    expect(linkOf("Share purchase agreement")).toBeNull();
    expect(linkOf("example.com")).toBeNull();
    expect(linkOf("ftp://example.com/filing.zip")).toBeNull();
    expect(clipboardItemLink(IMAGE_ITEM)).toBeNull();
  });

  test("reads a formatted clip whose plain text is a link", () => {
    expect(
      clipboardItemLink({
        ...FORMATTED_ITEM,
        plainText: "https://example.com/exhibit",
      })?.host,
    ).toBe("example.com");
  });
});

describe("clipboardUntitledName", () => {
  const KIND_LABELS = { dictation: "Dictation", image: "Image", text: "Text" };
  const BROWSER_SOURCE = {
    identifier: "com.google.Chrome",
    name: "Google Chrome",
    page: {
      host: "www.example.com",
      origin: "https://www.example.com",
      url: "https://www.example.com/ruling",
    },
    visualKey: null,
  };

  test("names a browser copy after its page", () => {
    expect(
      clipboardUntitledName(
        { ...IMAGE_ITEM, sourceApp: BROWSER_SOURCE },
        KIND_LABELS,
      ),
    ).toBe("example.com");
  });

  test("names a link after its host, else the clip after its kind", () => {
    expect(
      clipboardUntitledName(
        { ...TEXT_ITEM, plainText: "https://court.example/decision" },
        KIND_LABELS,
      ),
    ).toBe("court.example");
    expect(clipboardUntitledName(TEXT_ITEM, KIND_LABELS)).toBe("Text");
    expect(clipboardUntitledName(IMAGE_ITEM, KIND_LABELS)).toBe("Image");
  });

  test("skips an app source without a page", () => {
    expect(
      clipboardUntitledName(
        {
          ...TEXT_ITEM,
          sourceApp: { ...BROWSER_SOURCE, name: "Word", page: null },
        },
        KIND_LABELS,
      ),
    ).toBe("Text");
  });

  test("labels a dictation as one, whatever its text looks like", () => {
    const dictation = {
      ...TEXT_ITEM,
      name: null,
      origin: "dictation",
      plainText: "https://court.example/decision",
    } satisfies ClipboardItem;
    expect(isClipboardDictation(dictation)).toBe(true);
    expect(clipboardUntitledName(dictation, KIND_LABELS)).toBe("Dictation");
    expect(isClipboardDictation(TEXT_ITEM)).toBe(false);
    expect(isClipboardDictation(IMAGE_ITEM)).toBe(false);
  });
});

describe("long clips", () => {
  test("only a long text clip carries its whole size", () => {
    const long = { ...TEXT_ITEM, fullByteSize: 83_737 } satisfies ClipboardItem;
    expect(clipboardLongClipByteSize(long)).toBe(83_737);
    expect(clipboardLongClipByteSize(TEXT_ITEM)).toBeNull();
    expect(clipboardLongClipByteSize(IMAGE_ITEM)).toBeNull();
  });

  test("a size reads in the largest unit that keeps it at least 1", () => {
    const format = (bytes: number) => {
      const { options, value } = clipboardByteSize(bytes);
      return new Intl.NumberFormat("en", options).format(value);
    };
    expect(format(512)).toBe("512 byte");
    expect(format(83_737)).toBe("84 kB");
    expect(format(999_499)).toBe("999 kB");
    expect(format(999_500)).toBe("1 MB");
    expect(format(8_388_608)).toBe("8.4 MB");
  });
});

describe("clipboard editor name ownership", () => {
  test("history refreshes untouched names, including external clearing", () => {
    let draft = refreshClipboardEditorName(
      { type: "unchanged", value: "Original name" },
      "Timeline rename",
    );
    expect(draft).toEqual({ type: "unchanged", value: "Timeline rename" });
    draft = refreshClipboardEditorName(draft, null);
    expect(draft).toEqual({ type: "unchanged", value: "" });
  });

  test("history refresh never replaces an explicit name edit or clear", () => {
    for (const value of ["Editor rename", ""]) {
      for (const externalName of ["Timeline rename", null]) {
        expect(
          refreshClipboardEditorName({ type: "edited", value }, externalName),
        ).toEqual({
          type: "edited",
          value,
        });
      }
    }
  });
});

describe("paste format previews", () => {
  // Keys of a total map, so a new copy format cannot skip this matrix.
  const FORMATS = Object.keys({
    original: true,
    plainText: true,
  } as const satisfies Record<ClipboardCopyFormat, true>).filter(
    (format): format is ClipboardCopyFormat =>
      format === "original" || format === "plainText",
  );

  test("only a formatted clip renders as plain text, and only for its own preview", () => {
    for (const item of ITEMS) {
      for (const highlighted of ITEMS) {
        for (const format of FORMATS) {
          const preview = clipboardPastePreview(highlighted, format);
          const expected =
            item.id === highlighted.id &&
            item.type === "formattedText" &&
            format === "plainText"
              ? "plainText"
              : "original";
          expect(clipboardCardRenderFormat(item, [preview])).toBe(expected);
          expect(
            clipboardCardRenderFormat(item, [
              NO_CLIPBOARD_PASTE_PREVIEW,
              preview,
            ]),
          ).toBe(expected);
        }
      }
    }
  });

  test("a card without previews renders its clip as copied", () => {
    for (const item of ITEMS) {
      expect(clipboardCardRenderFormat(item, [])).toBe("original");
      expect(
        clipboardCardRenderFormat(item, [NO_CLIPBOARD_PASTE_PREVIEW]),
      ).toBe("original");
    }
  });

  test("a plain-text preview for an unformatted clip changes nothing", () => {
    for (const item of [TEXT_ITEM, IMAGE_ITEM]) {
      expect(
        clipboardCardRenderFormat(item, [
          { itemId: item.id, type: "plainText" },
        ]),
      ).toBe("original");
    }
  });
});
