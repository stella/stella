import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { ENTITY_KINDS } from "@stll/api-contract";
import { assertProperty } from "@stll/property-testing";

import {
  buildGridTemplate,
  DEFAULT_EXTRA_WIDTH_PX,
  type ExtraColumn,
  FILESYSTEM_CREATED_BY_ID,
  FILESYSTEM_UPDATED_AT_ID,
  FILESYSTEM_VERSION_ID,
  filesystemRowContentStyle,
  filesystemRowHeight,
  MIN_COLUMN_WIDTH_PX,
  NAME_COL_ID,
} from "./tree-view-columns.logic";

const REM_PX = 16;
/** The grid's column gap (`gap-x-4`) and inline padding (`px-2`). */
const COLUMN_GAP_PX = 16;
const ROW_PADDING_PX = 16;
/** The Name column's floor before the list scrolls, and its preferred width. */
const NAME_FLOOR_PX = 256;
const NAME_PREFERRED_PX = 320;

/** A CSS length of the template in px, for a list `listWidth` px wide. */
const lengthPx = (length: string, listWidth: number): number => {
  const clamped =
    /^clamp\((\S+), calc\(100cqi - (\S+) - (\S+)\), (\S+)\)$/u.exec(length);
  if (clamped !== null) {
    const [, floor = "", columns = "", spacing = "", preferred = ""] = clamped;
    return Math.max(
      lengthPx(floor, listWidth),
      Math.min(
        listWidth - lengthPx(columns, listWidth) - lengthPx(spacing, listWidth),
        lengthPx(preferred, listWidth),
      ),
    );
  }
  const match = /^(\d+(?:\.\d+)?)(px|rem)$/u.exec(length);
  if (match === null) {
    throw new Error(`not a length this test resolves: ${length}`);
  }
  const value = Number(match[1]);
  return match[2] === "rem" ? value * REM_PX : value;
};

/** Splits at `separator` outside parentheses. */
const splitOutsideParentheses = (value: string, separator: string) => {
  const parts: string[] = [];
  let depth = 0;
  let part = "";
  for (const character of value) {
    depth += Number(character === "(") - Number(character === ")");
    if (character === separator && depth === 0) {
      parts.push(part.trim());
      part = "";
    } else {
      part += character;
    }
  }
  return [...parts, part.trim()];
};

/** Tracks as their narrowest and widest, in px; `null` grows without end. */
const tracksOf = (template: string, listWidth: number) =>
  splitOutsideParentheses(template, " ").map((track) => {
    if (!track.startsWith("minmax(")) {
      const width = lengthPx(track, listWidth);
      return { narrowest: width, widest: width };
    }
    const [min = "", max = ""] = splitOutsideParentheses(
      track.slice("minmax(".length, -1),
      ",",
    );
    return {
      narrowest: lengthPx(min, listWidth),
      widest: max.endsWith("fr") ? null : lengthPx(max, listWidth),
    };
  });

const narrowest = (template: string, listWidth: number) => {
  const tracks = tracksOf(template, listWidth);
  return (
    tracks.reduce((sum, track) => sum + track.narrowest, 0) +
    COLUMN_GAP_PX * (tracks.length - 1) +
    ROW_PADDING_PX
  );
};

/**
 * The widths a grid gives its tracks: every track starts at its narrowest,
 * the ones with a fixed widest share what is left until they reach it, and
 * only then does the flexible one take the rest.
 */
const resolvedWidths = (template: string, listWidth: number) => {
  const tracks = tracksOf(template, listWidth);
  const widths = tracks.map((track) => track.narrowest);
  let free = listWidth - narrowest(template, listWidth);
  let growing = tracks.flatMap(({ narrowest: from, widest }, index) =>
    widest !== null && widest > from ? [{ index, widest }] : [],
  );
  while (free > 0.001 && growing.length > 0) {
    const share = free / growing.length;
    for (const { index, widest } of growing) {
      const width = widths[index] ?? 0;
      const grown = Math.min(share, widest - width);
      widths[index] = width + grown;
      free -= grown;
    }
    growing = growing.filter(
      ({ index, widest }) => widest - (widths[index] ?? 0) > 0.001,
    );
  }
  return widths.map((width, index) =>
    tracks[index]?.widest === null ? width + Math.max(0, free) : width,
  );
};

const METADATA_COLUMNS: ExtraColumn[] = [
  { type: "metadata", id: FILESYSTEM_CREATED_BY_ID, label: "Author" },
  { type: "metadata", id: FILESYSTEM_UPDATED_AT_ID, label: "Last updated" },
  { type: "metadata", id: FILESYSTEM_VERSION_ID, label: "Version" },
];

describe("buildGridTemplate", () => {
  test("a phone keeps only the name and actions even with stored widths", () => {
    expect(
      buildGridTemplate(METADATA_COLUMNS, { [NAME_COL_ID]: 735 }, 390),
    ).toBe("minmax(0px, 1fr) 3.5rem");
  });
  test.each([390, 624, 960, 1280])(
    "the actions track fits both icon buttons outside the content at %ipx",
    (width) => {
      const template = buildGridTemplate(METADATA_COLUMNS, {}, width);
      const tracks = splitOutsideParentheses(template, " ");
      const actions = tracks.pop() ?? "";
      expect(lengthPx(actions, width)).toBeGreaterThanOrEqual(2 * 28);
      expect(filesystemRowContentStyle(template).gridTemplateColumns).toBe(
        tracks.join(" "),
      );
    },
  );
  test("a narrow saved name stays readable, and a wide one leaves other columns reachable", () => {
    const widths = { [NAME_COL_ID]: 80 };
    expect(
      tracksOf(buildGridTemplate(METADATA_COLUMNS, widths, 960), 960).at(0)
        ?.narrowest,
    ).toBe(256);
    expect(widths[NAME_COL_ID]).toBe(80);
    expect(
      tracksOf(
        buildGridTemplate(METADATA_COLUMNS, { [NAME_COL_ID]: 800 }, 640),
        640,
      ).at(0)?.narrowest,
    ).toBe(416);
  });
  test("a list with its default columns fits beside a docked pane without scrolling sideways", () => {
    // A 1280px window with the sidebar and the inspector at its default
    // 512px leaves the list about 512px. Use compact rows there.
    const template = buildGridTemplate(METADATA_COLUMNS, {}, 512);
    expect(narrowest(template, 512)).toBeLessThanOrEqual(512);
  });

  test("a column nobody sized yields between the minimum and its default width", () => {
    const tracks = tracksOf(buildGridTemplate(METADATA_COLUMNS, {}), 1024);
    expect(tracks.slice(1, -1)).toEqual([
      { narrowest: MIN_COLUMN_WIDTH_PX, widest: DEFAULT_EXTRA_WIDTH_PX },
      { narrowest: MIN_COLUMN_WIDTH_PX, widest: 192 },
      { narrowest: MIN_COLUMN_WIDTH_PX, widest: DEFAULT_EXTRA_WIDTH_PX },
    ]);
    expect(tracks.at(0)?.widest).toBeNull();
  });

  test("Last updated gets room for longer translations when the list is wide", () => {
    const wide = resolvedWidths(buildGridTemplate(METADATA_COLUMNS, {}), 1024);
    const narrow = resolvedWidths(buildGridTemplate(METADATA_COLUMNS, {}), 640);
    expect(wide.at(2)).toBe(192);
    expect(narrow.at(2)).toBeLessThan(DEFAULT_EXTRA_WIDTH_PX);
  });

  test("a width someone dragged a column to is kept as it is", () => {
    const nameWidth = DEFAULT_EXTRA_WIDTH_PX * 3;
    const updatedWidth = MIN_COLUMN_WIDTH_PX + 16;
    const tracks = tracksOf(
      buildGridTemplate(METADATA_COLUMNS, {
        [NAME_COL_ID]: nameWidth,
        [FILESYSTEM_UPDATED_AT_ID]: updatedWidth,
      }),
      1024,
    );
    expect(tracks.at(0)).toEqual({ narrowest: nameWidth, widest: nameWidth });
    expect(tracks.at(2)).toEqual({
      narrowest: updatedWidth,
      widest: updatedWidth,
    });
  });

  test("the other columns yield to their minimum before the Name column does", async () => {
    await assertProperty(
      "the other columns yield to their minimum before the Name column does",
      fc.property(
        fc.array(fc.option(fc.integer({ min: 80, max: 400 })), {
          maxLength: 8,
        }),
        fc.integer({ min: 240, max: 2400 }),
        (storedWidths, listWidth) => {
          const columns = storedWidths.map((_, index) => ({
            id: `column-${String(index)}`,
          }));
          const stored = Object.fromEntries(
            storedWidths.flatMap((width, index) =>
              width === null ? [] : [[`column-${String(index)}`, width]],
            ),
          );
          const template = buildGridTemplate(columns, stored);
          const [name = 0, ...others] = resolvedWidths(template, listWidth);
          const unsized = others
            .slice(0, -1)
            .filter((_, index) => storedWidths[index] === null);
          const widestUnsized = Math.max(0, ...unsized);

          expect(name).toBeGreaterThanOrEqual(
            Math.max(NAME_FLOOR_PX, widestUnsized),
          );
          if (widestUnsized > MIN_COLUMN_WIDTH_PX + 0.01) {
            expect(name).toBeGreaterThanOrEqual(NAME_PREFERRED_PX);
          }
          // Asking for the preferred width never makes the list scroll: it
          // does only when even the floor leaves no room.
          if (narrowest(template, listWidth) > listWidth) {
            expect(name).toBe(NAME_FLOOR_PX);
          }
        },
      ),
    );
  });
});

describe("filesystemRowHeight", () => {
  test("gives every kind one height in a wide list", () => {
    const heights = ENTITY_KINDS.map((kind) =>
      filesystemRowHeight({ compact: false, kind }),
    );
    expect(new Set(heights).size).toBe(1);
  });

  test("keeps a narrow list's folders shorter than its files, which have a second line", () => {
    const folder = filesystemRowHeight({ compact: true, kind: "folder" });
    for (const kind of ENTITY_KINDS.filter((entry) => entry !== "folder")) {
      expect(folder).toBeLessThan(filesystemRowHeight({ compact: true, kind }));
    }
  });
});
