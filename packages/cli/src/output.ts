// Output layer (spec 051 S4). Every response is parsed as
// `JSON.parse(content[0].text)` upstream; here we pick the render shape as a
// discriminated union (page envelope / single object / windowed text / raw
// text) and render it as a table (default on a TTY) or pretty JSON (default off
// a TTY), honoring `--output`/`--json`/`--table`. `nextCursor` hints and `--all`
// truncation notices go to stderr so a piped JSON stdout stays clean.

import { panic } from "better-result";

import {
  SEARCH_PAGE_END,
  type SearchPageEnd,
} from "./generated/mcp-contract.js";
import { EXIT_CODES, type ExitCode } from "./mcp-constants.js";
import { pageEndOf, shouldReportStop, STOPPED_NOTICE } from "./page-end.js";
import type { CompositeView } from "./route-types.js";

export type OutputFormat = "json" | "table" | "jsonl";

/** Reserved output flags read off a parsed command's flags. */
export type OutputFlags = {
  output?: OutputFormat | undefined;
  json?: boolean | undefined;
  table?: boolean | undefined;
};

export const selectFormat = ({
  flags,
  isTTY,
}: {
  flags: OutputFlags;
  isTTY: boolean;
}): OutputFormat => {
  if (flags.output !== undefined) {
    return flags.output;
  }
  if (flags.json === true) {
    return "json";
  }
  if (flags.table === true) {
    return "table";
  }
  return isTTY ? "table" : "json";
};

/**
 * Render one JSON value as a single JSONL line (spec 049 §3). Objects and
 * scalars alike collapse to one compact line on stdout.
 */
export const jsonlLine = (value: unknown): string =>
  `${JSON.stringify(value)}\n`;

/** The mutually exclusive render shapes (spec S4). */
export type RenderPlan =
  | {
      kind: "page";
      itemsKey: string;
      items: readonly unknown[];
      payload: unknown;
      nextCursor: string | null;
      /** What follows the page; see `pageEndOf`. */
      end: SearchPageEnd;
      columns: readonly string[] | undefined;
    }
  | { kind: "single"; payload: unknown }
  /** A page of one full read: JSON keeps `payload`, the rest show `record`. */
  | {
      kind: "full-read";
      payload: unknown;
      record: Record<string, unknown>;
      /** What follows the page; see `pageEndOf`. */
      end: SearchPageEnd;
    }
  /** One record holding tables; see `ToolAnnotation.composite`. */
  | { kind: "composite"; payload: unknown; view: CompositeView }
  | {
      kind: "windowed-text";
      inlineScriptWarning?: string;
      text: string;
      nextCursor: string | null;
      url?: string | null;
      source_url?: string;
    }
  /** A windowed-text read whose response holds no text; see `TEXT_UNAVAILABLE_REASONS`. */
  | {
      kind: "text-unavailable";
      reason: TextUnavailableReason;
      textPath: string;
      payload: unknown;
    }
  | { kind: "raw-text"; text: string };

/**
 * Why a windowed-text read printed no text. A closed set, emitted under
 * `--json` as `textUnavailable.reason` beside `text: null`, so a script tells
 * "no text" from "empty text" without parsing a message:
 * - `no_text`: the server answered and stated there is no text (`null` at the
 *   leaf's text path). The response's own fields say why (a withheld or
 *   unavailable reason), so the whole response is kept beside the outcome.
 * - `not_in_response`: the response carries nothing at the path this command
 *   reads its text from. The command was built for a different response shape
 *   than the server sent, usually an older CLI against a newer server.
 */
export const TEXT_UNAVAILABLE_REASONS = {
  noText: "no_text",
  notInResponse: "not_in_response",
} as const;

type TextUnavailableReason =
  (typeof TEXT_UNAVAILABLE_REASONS)[keyof typeof TEXT_UNAVAILABLE_REASONS];

/**
 * The exit class of a rendered plan, when the plan itself decides one.
 * `no_text` is an answer, so it exits 0 like every other outcome the server
 * types per subject (a batch read's `not_found` entry exits 0 too).
 * `not_in_response` means the CLI could not read the response it got: the
 * documented "unexpected" class, never a silent success.
 */
export const renderPlanExitCode = (plan: RenderPlan): ExitCode | undefined => {
  if (plan.kind !== "text-unavailable") {
    return undefined;
  }
  switch (plan.reason) {
    case TEXT_UNAVAILABLE_REASONS.noText: {
      return EXIT_CODES.ok;
    }
    case TEXT_UNAVAILABLE_REASONS.notInResponse: {
      return EXIT_CODES.unexpected;
    }
    default: {
      plan.reason satisfies never;
      return panic("Unhandled text-unavailable reason");
    }
  }
};

const textUnavailableMessage = (
  reason: TextUnavailableReason,
  textPath: string,
): string => {
  switch (reason) {
    case TEXT_UNAVAILABLE_REASONS.noText: {
      return `No text: the server states none for this read (\`${textPath}\` is null); the response fields say why.`;
    }
    case TEXT_UNAVAILABLE_REASONS.notInResponse: {
      return `No text: the response has nothing at \`${textPath}\`, so this command expects a different response shape than the server sent. Upgrade with: npm i -g @stll/cli`;
    }
    default: {
      reason satisfies never;
      return panic("Unhandled text-unavailable reason");
    }
  }
};

/** The `--json` / JSONL shape of a read that has no text to print. */
const textUnavailableEnvelope = (
  plan: Extract<RenderPlan, { kind: "text-unavailable" }>,
) => ({
  text: null,
  textUnavailable: { reason: plan.reason, textPath: plan.textPath },
  response: plan.payload,
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asString = (value: unknown): string | null =>
  typeof value === "string" ? value : null;

const arrayAt = (payload: unknown, key: string): readonly unknown[] | null => {
  if (!isRecord(payload) || !Object.hasOwn(payload, key)) {
    return null;
  }
  const value = payload[key];
  return Array.isArray(value) ? value : null;
};

const fieldOf = (payload: unknown, key: string): unknown =>
  isRecord(payload) && Object.hasOwn(payload, key) ? payload[key] : undefined;

/**
 * The path `--all` merges concatenated windows back to. A merged payload is
 * the CLI's own shape, not the tool's, so the two sites that build and read
 * it name the same constant rather than both spelling `"text"`.
 */
export const MERGED_TEXT_PATH = "text";

/**
 * One value at a dot-separated path (`statute.text`). A read that nests its
 * subject (`{ statute: { text } }`) is as ordinary as one that does not, and
 * a missing segment is an absent value rather than a throw.
 */
export const valueAtPath = (payload: unknown, path: string): unknown => {
  let current: unknown = payload;
  for (const key of path.split(".")) {
    if (!isRecord(current) || !Object.hasOwn(current, key)) {
      return undefined;
    }
    current = current[key];
  }
  return current;
};

/** The key of a listed record that holds what `--detail full` adds. */
const FULL_READ_DETAIL_KEY = "detail";

/**
 * The one record of a full read, or null when the page is a listing. A page
 * of one record carrying `detail` is a full read however the call asked for
 * it: a table row would hide what was read.
 */
const fullReadRecord = (
  items: readonly unknown[],
  fullRead: boolean,
): Record<string, unknown> | null => {
  const [only, ...others] = items;
  if (others.length > 0 || !isRecord(only)) {
    return null;
  }
  return fullRead || FULL_READ_DETAIL_KEY in only ? only : null;
};

/** A full read as one record: what `detail` adds sits beside the listed keys. */
const flattenFullRead = (
  record: Record<string, unknown>,
): Record<string, unknown> => {
  const { [FULL_READ_DETAIL_KEY]: detail, ...listed } = record;
  return isRecord(detail) ? { ...listed, ...detail } : record;
};

/**
 * Choose the render shape for a parsed payload given the leaf's annotations and
 * whether a single-read flip is active for this invocation (spec S4).
 */
export const buildRenderPlan = ({
  payload,
  itemsKey,
  textPath,
  singleReadActive,
  fullRead,
  columns,
  composite,
}: {
  payload: unknown;
  itemsKey: string | undefined;
  /** Set exactly for a windowed-text leaf; see `LeafCommandSpec.textPath`. */
  textPath: string | undefined;
  singleReadActive: boolean;
  /** The call asked for one listed record in full (`--detail full`). */
  fullRead?: boolean | undefined;
  columns: readonly string[] | undefined;
  composite?: CompositeView | undefined;
}): RenderPlan => {
  if (textPath !== undefined) {
    const text = valueAtPath(payload, textPath);
    // Only a string is text. Anything else printed as "" would read as a
    // document that is empty, which is the one answer a missing or withheld
    // text must never look like.
    if (typeof text !== "string") {
      return {
        kind: "text-unavailable",
        reason:
          text === null
            ? TEXT_UNAVAILABLE_REASONS.noText
            : TEXT_UNAVAILABLE_REASONS.notInResponse,
        textPath,
        payload,
      };
    }
    const containerPath = textPath.slice(
      0,
      Math.max(0, textPath.lastIndexOf(".")),
    );
    const container =
      containerPath === "" ? payload : valueAtPath(payload, containerPath);
    const url = fieldOf(container, "url");
    const sourceUrl = fieldOf(container, "source_url");
    const inlineScriptWarning = fieldOf(container, "inlineScriptWarning");
    return {
      kind: "windowed-text",
      ...(typeof inlineScriptWarning === "string"
        ? { inlineScriptWarning }
        : {}),
      ...(typeof url === "string" || url === null ? { url } : {}),
      ...(typeof sourceUrl === "string" ? { source_url: sourceUrl } : {}),
      text,
      nextCursor: asString(fieldOf(payload, "nextCursor")),
    };
  }
  // Another outcome of the same tool (one without the tables) is one record.
  if (
    composite !== undefined &&
    arrayAt(payload, rowsRootKey(composite.sections[0].rows)) !== null
  ) {
    return { kind: "composite", payload, view: composite };
  }
  if (itemsKey !== undefined) {
    const items = arrayAt(payload, itemsKey);
    const record =
      items === null ? null : fullReadRecord(items, fullRead === true);
    if (record !== null) {
      return {
        kind: "full-read",
        payload,
        record,
        end: pageEndOf(payload, asString(fieldOf(payload, "nextCursor"))),
      };
    }
    if (!singleReadActive && items !== null) {
      const nextCursor = asString(fieldOf(payload, "nextCursor"));
      return {
        kind: "page",
        itemsKey,
        items,
        payload,
        nextCursor,
        end: pageEndOf(payload, nextCursor),
        columns,
      };
    }
  }
  return { kind: "single", payload };
};

/** The top-level key a composite section's rows path starts from. */
const rowsRootKey = (rows: string): string =>
  (rows.split(".").at(0) ?? rows).replace(/\[\]$/u, "");

type GatheredRow = { row: unknown; parent: unknown };

/**
 * The records at a composite section's `rows` path, each with the record it
 * was read from. A `[]` segment spreads an array, so `lists[].possibleMatches`
 * yields every list's matches, each beside its list.
 */
const gatherRows = (payload: unknown, rows: string): GatheredRow[] => {
  const segments = rows.split(".");
  const last = (segments.pop() ?? rows).replace(/\[\]$/u, "");
  let holders: readonly unknown[] = [payload];
  for (const segment of segments) {
    holders = segment.endsWith("[]")
      ? holders.flatMap((holder) => {
          // A holder without the array (a list that failed) adds no rows.
          const spread = arrayAt(holder, segment.slice(0, -2));
          if (spread === null) {
            return [];
          }
          return spread;
        })
      : holders.map((holder) => fieldOf(holder, segment));
  }
  return holders.flatMap((holder) => {
    const found = arrayAt(holder, last);
    return found === null ? [] : found.map((row) => ({ row, parent: holder }));
  });
};

/** A composite column read from the record a row was gathered from. */
const PARENT_PREFIX = "^.";

const columnHeader = (column: string): string =>
  column.startsWith(PARENT_PREFIX)
    ? column.slice(PARENT_PREFIX.length)
    : column;

const columnValue = ({ row, parent }: GatheredRow, column: string): unknown =>
  column.startsWith(PARENT_PREFIX)
    ? valueAtPath(parent, column.slice(PARENT_PREFIX.length))
    : valueAtPath(row, column);

const isScalar = (value: unknown): value is string | number | boolean =>
  typeof value === "string" ||
  typeof value === "number" ||
  typeof value === "boolean";

const formatCell = (value: unknown): string => {
  if (value === null || value === undefined) {
    return "";
  }
  if (isScalar(value)) {
    return String(value);
  }
  if (Array.isArray(value) && value.every(isScalar)) {
    return value.map(String).join(", ");
  }
  return JSON.stringify(value);
};

const MIN_COLUMN_WIDTH = 8;
const COLUMN_GUTTER = 2;
const ELLIPSIS = "\u2026";

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** East Asian wide and fullwidth forms, and pictographic emoji: two terminal cells. */
const WIDE_GRAPHEME =
  /^[\u1100-\u115F\u2E80-\u303E\u3041-\u33FF\u3400-\u4DBF\u4E00-\u9FFF\uA000-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6\u{1F300}-\u{1F64F}\u{1F680}-\u{1F6FF}\u{1F900}-\u{1F9FF}\u{20000}-\u{3FFFD}]/u;
/** Combining marks alone take no cell; so do the joiners and the emoji variation selector. */
const COMBINING_MARKS = /^\p{M}+$/u;
const ZERO_WIDTH_CODE_POINTS: ReadonlySet<number> = new Set([
  0x20_0b, 0x20_0c, 0x20_0d, 0xfe_0f,
]);

const isZeroWidth = (grapheme: string): boolean => {
  if (COMBINING_MARKS.test(grapheme)) {
    return true;
  }
  for (const char of grapheme) {
    if (!ZERO_WIDTH_CODE_POINTS.has(char.codePointAt(0) ?? -1)) {
      return false;
    }
  }
  return true;
};

const graphemeWidth = (grapheme: string): number => {
  if (isZeroWidth(grapheme)) {
    return 0;
  }
  return WIDE_GRAPHEME.test(grapheme) ? 2 : 1;
};

/**
 * Terminal cells a string occupies. UTF-16 length is wrong for CJK (two cells
 * per character), emoji (surrogate pairs, one or two cells) and combining
 * marks (zero), all of which appear in legal names and document titles.
 */
export const displayWidth = (text: string): number => {
  let width = 0;
  for (const { segment } of graphemes.segment(text)) {
    width += graphemeWidth(segment);
  }
  return width;
};

/** Cut on grapheme boundaries so a surrogate pair or a mark is never split. */
const truncate = (text: string, width: number): string => {
  if (displayWidth(text) <= width) {
    return text;
  }
  const budget = Math.max(width - 1, 1);
  let out = "";
  let used = 0;
  for (const { segment } of graphemes.segment(text)) {
    const cells = graphemeWidth(segment);
    if (used + cells > budget) {
      break;
    }
    out += segment;
    used += cells;
  }
  return `${out}${ELLIPSIS}`;
};

const padToWidth = (text: string, width: number): string =>
  `${text}${" ".repeat(Math.max(width - displayWidth(text), 0))}`;

/**
 * Shrink the widest columns first until one row fits `width`; a column never
 * drops below `MIN_COLUMN_WIDTH`, so a very narrow terminal still shows every
 * column and the reader scrolls instead of losing one.
 */
const fitWidths = (
  natural: readonly number[],
  width: number | undefined,
): number[] => {
  const fitted = [...natural];
  if (width === undefined) {
    return fitted;
  }
  const total =
    fitted.reduce((sum, columnWidth) => sum + columnWidth, 0) +
    COLUMN_GUTTER * (fitted.length - 1);
  let excess = total - width;
  if (excess <= 0 || fitted.length === 0) {
    return fitted;
  }
  const order = fitted
    .map((columnWidth, index) => ({ columnWidth, index }))
    .toSorted((a, b) => b.columnWidth - a.columnWidth || a.index - b.index);
  let count = 1;
  while (excess > 0) {
    const first = order[0];
    if (first === undefined) {
      break;
    }
    const currentHeight = fitted[first.index] ?? MIN_COLUMN_WIDTH;
    if (currentHeight <= MIN_COLUMN_WIDTH) {
      break;
    }
    while (
      count < order.length &&
      (fitted[order[count]?.index ?? -1] ?? MIN_COLUMN_WIDTH) === currentHeight
    ) {
      count += 1;
    }
    const nextEntry = order[count];
    const nextHeight =
      nextEntry === undefined
        ? MIN_COLUMN_WIDTH
        : Math.max(
            MIN_COLUMN_WIDTH,
            fitted[nextEntry.index] ?? MIN_COLUMN_WIDTH,
          );
    const drop = currentHeight - nextHeight;
    const capacity = drop * count;
    if (excess >= capacity) {
      for (let i = 0; i < count; i += 1) {
        const entry = order[i];
        if (entry !== undefined) {
          fitted[entry.index] = nextHeight;
        }
      }
      excess -= capacity;
      continue;
    }
    const uniformDrop = Math.floor(excess / count);
    const remainder = excess % count;
    const activeIndices = order
      .slice(0, count)
      .map((entry) => entry.index)
      .toSorted((a, b) => a - b);
    for (let i = 0; i < activeIndices.length; i += 1) {
      const columnIndex = activeIndices[i];
      if (columnIndex !== undefined) {
        fitted[columnIndex] =
          currentHeight - uniformDrop - (i < remainder ? 1 : 0);
      }
    }
    excess = 0;
  }
  return fitted;
};

/** What an empty page says: only the end of the results has none. */
const EMPTY_PAGE_TEXT = {
  [SEARCH_PAGE_END.MORE]: "(no results on this page)",
  [SEARCH_PAGE_END.STOPPED]: "(no results reached)",
  [SEARCH_PAGE_END.COMPLETE]: "(no results)",
} as const satisfies Record<SearchPageEnd, string>;

const renderTable = ({
  items,
  columns,
  end,
  width,
}: {
  items: readonly unknown[];
  columns: readonly string[] | undefined;
  end: SearchPageEnd;
  width: number | undefined;
}): string => {
  if (items.length === 0) {
    return EMPTY_PAGE_TEXT[end];
  }
  const first = items.at(0);
  // `writeStatuteWarnings` tells a warning in full, so it is no inferred column.
  const allCols =
    columns ??
    (isRecord(first)
      ? Object.keys(first).filter((key) => key !== "inlineScriptWarning")
      : ["value"]);
  const allRows = items.map((item) =>
    allCols.map((col) =>
      isRecord(item) ? formatCell(fieldOf(item, col)) : formatCell(item),
    ),
  );
  // An inferred column that is empty on every row carries nothing; a caller's
  // explicit column list is kept as given.
  const keep = allCols.map(
    (_col, index) =>
      columns !== undefined || allRows.some((row) => row[index] !== ""),
  );
  const cols = keep.some(Boolean)
    ? allCols.filter((_col, index) => keep[index])
    : allCols;
  const rows = allRows.map((row) =>
    keep.some(Boolean) ? row.filter((_cell, index) => keep[index]) : row,
  );
  const widths = fitWidths(
    cols.map((col, index) => {
      let columnWidth = displayWidth(col);
      for (const row of rows) {
        columnWidth = Math.max(columnWidth, displayWidth(row[index] ?? ""));
      }
      return columnWidth;
    }),
    width,
  );
  const pad = (cells: readonly string[]): string =>
    cells
      .map((cell, index) => {
        const columnWidth = widths[index] ?? displayWidth(cell);
        return padToWidth(truncate(cell, columnWidth), columnWidth);
      })
      .join(" ".repeat(COLUMN_GUTTER))
      .trimEnd();
  const header = pad(cols);
  const separator = widths
    .map((columnWidth) => "-".repeat(columnWidth))
    .join(" ".repeat(COLUMN_GUTTER));
  return [header, separator, ...rows.map(pad)].join("\n");
};

/**
 * One level of nesting is flattened to dotted keys (`matter.name`), so a
 * response that groups its fields reads as a list instead of JSON blobs.
 */
const flattenRecord = (
  payload: Record<string, unknown>,
): readonly (readonly [string, unknown])[] => {
  const entries: (readonly [string, unknown])[] = [];
  for (const [key, value] of Object.entries(payload)) {
    if (isRecord(value) && Object.keys(value).length > 0) {
      for (const [subKey, subValue] of Object.entries(value)) {
        entries.push([`${key}.${subKey}`, subValue]);
      }
      continue;
    }
    entries.push([key, value]);
  }
  return entries;
};

const renderKeyValue = (
  payload: unknown,
  width: number | undefined,
): string => {
  if (!isRecord(payload)) {
    return formatCell(payload);
  }
  const entries = flattenRecord(payload);
  if (entries.length === 0) {
    return "(empty)";
  }
  let keyWidth = -Infinity;
  for (const [key] of entries) {
    keyWidth = Math.max(keyWidth, displayWidth(key));
  }
  const valueWidth =
    width === undefined
      ? undefined
      : Math.max(width - keyWidth - COLUMN_GUTTER, MIN_COLUMN_WIDTH);
  return entries
    .map(([key, value]) => {
      const cell = formatCell(value);
      // A value with no whitespace is an identifier, token, or URL: cut short
      // it cannot be copied into the next command, so it may wrap instead.
      const shown =
        valueWidth === undefined || !/\s/u.test(cell)
          ? cell
          : truncate(cell, valueWidth);
      return `${padToWidth(key, keyWidth)}${" ".repeat(COLUMN_GUTTER)}${shown}`.trimEnd();
    })
    .join("\n");
};

/**
 * Summary lines, then one titled table per section. A section with no rows
 * says so, so an empty table is never mistaken for a missing one.
 */
const renderComposite = (
  payload: unknown,
  view: CompositeView,
  width: number | undefined,
): string => {
  const summary = new Map<string, unknown>();
  for (const path of view.summary) {
    const value = valueAtPath(payload, path);
    if (value !== undefined && value !== null) {
      summary.set(path, value);
    }
  }
  const blocks = [renderKeyValue(Object.fromEntries(summary), width)];
  for (const section of view.sections) {
    const headers = section.columns.map((column) => columnHeader(column));
    const rows = gatherRows(payload, section.rows).map((gathered) =>
      Object.fromEntries(
        section.columns.map((column) => [
          columnHeader(column),
          columnValue(gathered, column),
        ]),
      ),
    );
    blocks.push(
      rows.length === 0
        ? `${section.title}: none`
        : `${section.title}\n${renderTable({ items: rows, columns: headers, end: SEARCH_PAGE_END.COMPLETE, width })}`,
    );
  }
  return blocks.join("\n\n");
};

const ARES_TRADE_LICENCE_VIEW = {
  summary: ["hit.details.company.rzp.asOf"],
  sections: [
    {
      title: "Trade licences (RŽP)",
      rows: "hit.details.company.rzp.licences",
      columns: ["subject", "kindCode", "status", "startsOn", "endsOn"],
    },
  ],
} satisfies CompositeView;

const renderSingle = (payload: unknown, width: number | undefined): string => {
  const overview = renderKeyValue(payload, width);
  if (valueAtPath(payload, "hit.details.registry") !== "ares") {
    return overview;
  }
  switch (valueAtPath(payload, "hit.details.company.rzp.status")) {
    case "complete":
      return `${overview}\n\n${renderComposite(payload, ARES_TRADE_LICENCE_VIEW, width)}`;
    case "not_found":
      return `${overview}\n\nTrade register (RŽP)  No registration found`;
    case "unavailable":
      return `${overview}\n\nTrade register (RŽP)  Temporarily unavailable`;
    default:
      return overview;
  }
};

export type Writers = {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
};

const writeStatuteWarnings = (writers: Writers, items: readonly unknown[]) => {
  // A table takes its columns from the first hit and can truncate a warning.
  for (const item of items) {
    const warning = asString(fieldOf(item, "inlineScriptWarning"));
    if (warning !== null) {
      // A provision's history names the act once; its items carry documentId.
      const source =
        asString(fieldOf(item, "eli")) ?? asString(fieldOf(item, "documentId"));
      writers.stderr(
        source === null ? `${warning}\n` : `${source}: ${warning}\n`,
      );
    }
  }
};

/** A record's table fits its cells to the terminal, which would cut a warning. */
const writeRecordWarnings = (writers: Writers, payload: unknown): void => {
  for (const [key, value] of isRecord(payload) ? flattenRecord(payload) : []) {
    if (key.endsWith("inlineScriptWarning") && typeof value === "string") {
      writers.stderr(`${value}\n`);
    }
  }
};

/** A page's own note stands beside its items, which are all a table or a line shows. */
export const writePageWarning = (writers: Writers, payload: unknown): void => {
  const warning = asString(fieldOf(payload, "inlineScriptWarning"));
  if (warning !== null) {
    writers.stderr(`${warning}\n`);
  }
};

/** A stopped page says so on stderr; `--all` states its last page's stop once. */
const writeStop = (
  writers: Writers,
  allActive: boolean,
  { end, payload }: Extract<RenderPlan, { kind: "page" | "full-read" }>,
): void => {
  if (!allActive && shouldReportStop(payload, end)) {
    writers.stderr(STOPPED_NOTICE);
  }
};

/**
 * Render a plan to stdout, emitting a `--cursor` resume hint on stderr.
 * `width` is the terminal's column count; a table is fitted to it (columns
 * shrink, cells truncate with an ellipsis) so a row never wraps. JSON output
 * ignores it.
 */
export const renderResult = ({
  plan,
  format,
  writers,
  allActive,
  width,
}: {
  plan: RenderPlan;
  format: OutputFormat;
  writers: Writers;
  allActive: boolean;
  width?: number | undefined;
}): void => {
  if (plan.kind === "raw-text") {
    writers.stdout(plan.text.endsWith("\n") ? plan.text : `${plan.text}\n`);
    return;
  }

  if (plan.kind === "windowed-text") {
    const { kind: _kind, nextCursor, ...window } = plan;
    const textResult = {
      ...window,
      ...(allActive && nextCursor !== null ? { nextCursor } : {}),
    };
    if (format === "json") {
      writers.stdout(`${JSON.stringify(textResult, null, 2)}\n`);
    } else if (format === "jsonl") {
      writers.stdout(jsonlLine(textResult));
    } else {
      if (plan.inlineScriptWarning !== undefined) {
        writers.stderr(`${plan.inlineScriptWarning}\n`);
      }
      writers.stdout(plan.text.endsWith("\n") ? plan.text : `${plan.text}\n`);
    }
    if (!allActive && plan.nextCursor !== null) {
      writers.stderr(`more: --cursor ${plan.nextCursor}\n`);
    }
    return;
  }

  if (plan.kind === "text-unavailable") {
    if (format === "json") {
      writers.stdout(
        `${JSON.stringify(textUnavailableEnvelope(plan), null, 2)}\n`,
      );
    } else if (format === "jsonl") {
      writers.stdout(jsonlLine(textUnavailableEnvelope(plan)));
    } else {
      writeRecordWarnings(writers, plan.payload);
      writers.stdout(`${renderKeyValue(plan.payload, width)}\n`);
    }
    writers.stderr(`${textUnavailableMessage(plan.reason, plan.textPath)}\n`);
    return;
  }

  if (plan.kind === "composite") {
    if (format === "json") {
      writers.stdout(`${JSON.stringify(plan.payload, null, 2)}\n`);
    } else if (format === "jsonl") {
      writers.stdout(jsonlLine(plan.payload));
    } else {
      writers.stdout(`${renderComposite(plan.payload, plan.view, width)}\n`);
    }
    return;
  }

  if (plan.kind === "single") {
    if (format === "json") {
      writers.stdout(`${JSON.stringify(plan.payload, null, 2)}\n`);
    } else if (format === "jsonl") {
      writers.stdout(jsonlLine(plan.payload));
    } else {
      writeRecordWarnings(writers, plan.payload);
      writers.stdout(`${renderSingle(plan.payload, width)}\n`);
    }
    return;
  }

  if (plan.kind === "full-read") {
    if (format === "json") {
      writers.stdout(`${JSON.stringify(plan.payload, null, 2)}\n`);
    } else if (format === "jsonl") {
      // A full read is still a page of one: the line is its record.
      writers.stdout(jsonlLine(plan.record));
    } else {
      writers.stdout(`${renderSingle(flattenFullRead(plan.record), width)}\n`);
    }
    writeStop(writers, allActive, plan);
    return;
  }

  // page envelope
  if (format === "json") {
    writers.stdout(`${JSON.stringify(plan.payload, null, 2)}\n`);
  } else if (format === "jsonl") {
    // One item per line, so a page streams the same shape --all does (spec §3).
    writePageWarning(writers, plan.payload);
    for (const item of plan.items) {
      writers.stdout(jsonlLine(item));
    }
  } else {
    writePageWarning(writers, plan.payload);
    writeStatuteWarnings(writers, plan.items);
    writers.stdout(
      `${renderTable({ items: plan.items, columns: plan.columns, end: plan.end, width })}\n`,
    );
  }
  if (!allActive && plan.nextCursor !== null) {
    writers.stderr(`more: --cursor ${plan.nextCursor}\n`);
  }
  writeStop(writers, allActive, plan);
};

/** The terminal's column count when stdout is a TTY, else undefined (no fitting). */
export const terminalWidth = (context: {
  process: {
    stdout: { isTTY?: boolean | undefined; columns?: number | undefined };
  };
}): number | undefined =>
  context.process.stdout.isTTY === true
    ? context.process.stdout.columns
    : undefined;
