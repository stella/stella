/**
 * Census: a cursor a client made up is refused, with its fix.
 *
 * A client that must fill every declared property and has no cursor sends
 * `null` or `""`, and both read as no cursor. Any other value says the caller
 * means to continue: reading `"none"` or `"start"` as absent would hand a
 * paging caller page one as if it were the next. `cursorInput` therefore
 * refuses a value outside the issued class as `malformed_cursor` and says to
 * omit it, and this walks the registry to require that of every cursor
 * property rather than of the ones that remembered to opt in.
 *
 * A real cursor that arrives damaged is inside the class, so it reaches the
 * tool's own decoder, which refuses it there.
 */

import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import { AGENT_INPUT_REFUSAL_REASON } from "@stll/agent-input";
import { OPAQUE_CURSOR_KEYWORD } from "@stll/api-contract/opaque-cursor";

import {
  encodePaginationCursor,
  isIssuablePaginationCursor,
} from "@/api/lib/pagination";
import { isRecord } from "@/api/lib/type-guards";
import { windowBoundText } from "@/api/mcp/bound-text-window";
import { MCP_MODES } from "@/api/mcp/constants";
import { continuationTokenInput } from "@/api/mcp/input-schemas";
import { withOpaqueCursorMarkers } from "@/api/mcp/opaque-cursor-markers";
import {
  ALL_MCP_TOOL_DEFINITIONS,
  listStaticMcpToolDefinitions,
} from "@/api/mcp/static-tool-definitions";
import { toExportedMcpTools } from "@/api/mcp/surface-export";
import { mapValibotIssues } from "@/api/mcp/tool-utils";

/**
 * Cursor values observed from a client filling every declared property. Kept
 * verbatim: the list is evidence, not a grammar, and a rule derived from it
 * would be the thing under test.
 */
const MADE_UP_CURSORS = [
  " ",
  ". ",
  ". .",
  ". . .",
  ".  ",
  "0",
  "x",
  " x",
  "a",
  "/",
  ".",
  "__",
  "null",
  "no",
  "new",
  "reset",
  "start",
  "START",
  "initial",
  "first",
  "__start__",
  ".? no",
] as const;

/**
 * Invented values a tool keeps because it issues them. The BOE numbers its
 * pages from zero, so offset `0` is its first page.
 */
const MADE_UP_CURSOR_NAMES_FIRST_PAGE = new Set([
  'search_boe_legislation.cursor <- "0"',
]);

const definitionsWithRuntimeSchema = ALL_MCP_TOOL_DEFINITIONS.filter(
  (definition) => "inputSchemaSource" in definition,
);

/** A cursor under any name: `cursor`, `versions_cursor`, `text_cursor`. */
const isCursorProperty = (name: string): boolean => name.endsWith("cursor");

/** Advertised cursor properties a caller may omit. */
const cursorProperties = (schema: unknown): string[] => {
  if (!isRecord(schema)) {
    return [];
  }
  const { properties, required } = schema;
  const requiredNames = new Set(
    Array.isArray(required)
      ? required.filter((name) => typeof name === "string")
      : [],
  );
  return isRecord(properties)
    ? Object.keys(properties).filter(
        (name) => isCursorProperty(name) && !requiredNames.has(name),
      )
    : [];
};

/** One property's advertised JSON Schema node. */
const advertisedProperty = (schema: unknown, property: string): unknown => {
  const properties = isRecord(schema) ? schema["properties"] : undefined;
  return isRecord(properties) ? properties[property] : undefined;
};

/** Every string node under a cursor-named property, at any depth. */
const stringCursorNodes = (
  schema: unknown,
  path = "",
): { path: string; node: Record<string, unknown> }[] => {
  if (Array.isArray(schema)) {
    return schema.flatMap((item: unknown, index) =>
      stringCursorNodes(item, `${path}/${String(index)}`),
    );
  }
  if (!isRecord(schema)) {
    return [];
  }
  const properties = isRecord(schema["properties"])
    ? Object.entries(schema["properties"])
    : [];
  return [
    ...properties.flatMap(([name, node]) =>
      isCursorProperty(name) && isRecord(node) && node["type"] === "string"
        ? [{ path: `${path}/properties/${name}`, node }]
        : [],
    ),
    ...Object.entries(schema).flatMap(([key, nested]) =>
      key === "properties" && isRecord(nested)
        ? Object.entries(nested).flatMap(([name, node]) =>
            stringCursorNodes(node, `${path}/properties/${name}`),
          )
        : stringCursorNodes(nested, `${path}/${key}`),
    ),
  ];
};

/** Every (tool, cursor property) pair the registry declares with a validator. */
const cursorSites = definitionsWithRuntimeSchema.flatMap((definition) =>
  cursorProperties(definition.inputSchema).map((property) => ({
    definition,
    property,
  })),
);

const CURSOR_READING = {
  absent: "absent",
  refused: "refused",
} as const;

/**
 * How one tool reads one cursor value, isolated from the rest of its input: a
 * tool whose other properties are required fails on them whatever the cursor
 * says, so a whole-object outcome would hide the answer behind that failure.
 */
const cursorReading = (
  schema: v.GenericSchema,
  property: string,
  value: unknown,
): string => {
  const parsed = v.safeParse(schema, { [property]: value });
  if (parsed.issues?.some((issue) => v.getDotPath(issue) === property)) {
    return CURSOR_READING.refused;
  }
  const { output } = parsed;
  return isRecord(output) && output[property] !== undefined
    ? `value:${JSON.stringify(output[property])}`
    : CURSOR_READING.absent;
};

/** A real cursor, cut short: still readable text, no longer a page boundary. */
const TRUNCATED_REAL_CURSOR = encodePaginationCursor([
  "2026-01-01T00:00:00.000Z",
  "6f1c3a52-0000-4000-8000-000000000001",
]).slice(0, 16);

/** The reason a tool gives for refusing one cursor value, or how it read it. */
const cursorRefusal = (
  schema: v.GenericSchema,
  property: string,
  value: unknown,
): string => {
  const issues = v
    .safeParse(schema, { [property]: value })
    .issues?.filter((issue) => v.getDotPath(issue) === property);
  const [issue] = issues === undefined ? [] : mapValibotIssues(issues);
  return issue?.reason ?? cursorReading(schema, property, value);
};

describe("MCP cursor inputs refuse a made-up cursor", () => {
  test("every tool refuses an invented cursor as malformed", () => {
    const accepted: string[] = [];
    for (const { definition, property } of cursorSites) {
      for (const madeUp of MADE_UP_CURSORS) {
        const site = `${definition.name}.${property} <- ${JSON.stringify(madeUp)}`;
        const reading = cursorRefusal(
          definition.inputSchemaSource,
          property,
          madeUp,
        );
        if (
          reading !== AGENT_INPUT_REFUSAL_REASON.malformedCursor &&
          !MADE_UP_CURSOR_NAMES_FIRST_PAGE.has(site)
        ) {
          accepted.push(`${site} (${reading})`);
        }
      }
    }

    expect(
      accepted,
      `These cursor properties do not refuse an invented value as malformed_cursor, so a paging caller is handed page one as if it were the next: ${accepted.join(", ")}. Declare each with cursorInput.`,
    ).toEqual([]);
  });

  test("a continuation token no answer carried is refused as malformed", () => {
    const schema = v.strictObject({ token: continuationTokenInput });
    for (const madeUp of ["none", "start", " ", "A".repeat(32)]) {
      expect(cursorRefusal(schema, "token", madeUp)).toBe(
        AGENT_INPUT_REFUSAL_REASON.malformedCursor,
      );
    }
    expect(cursorReading(schema, "token", "0f".repeat(16))).toBe(
      `value:${JSON.stringify("0f".repeat(16))}`,
    );
  });

  test("null and the empty string stay absent too", () => {
    const accepted: string[] = [];
    for (const { definition, property } of cursorSites) {
      for (const placeholder of [null, ""]) {
        const reading = cursorReading(
          definition.inputSchemaSource,
          property,
          placeholder,
        );
        if (reading !== CURSOR_READING.absent) {
          accepted.push(
            `${definition.name}.${property} <- ${JSON.stringify(placeholder)} (${reading})`,
          );
        }
      }
    }

    expect(accepted).toEqual([]);
  });

  test("a truncated real cursor stays a cursor, so its decoder still refuses it", () => {
    // The premise: the cut cursor is still in the issued class, so what keeps
    // it out of the first page is the decoder, not this rule.
    expect(isIssuablePaginationCursor(TRUNCATED_REAL_CURSOR)).toBe(true);

    const window = windowBoundText({
      limit: 1,
      subject: "fixture",
      text: "long wording",
    });
    const truncatedTextCursor =
      window.type === "window"
        ? (window.nextTextCursor?.slice(0, -1) ?? panic("Missing text cursor"))
        : panic("Invalid text cursor fixture");

    const dropped: string[] = [];
    for (const { definition, property } of cursorSites) {
      // `search_boe_legislation` is the one exception: the BOE numbers its own
      // pages, so a base64 string is not a boundary it ever issued.
      if (definition.name === "search_boe_legislation") {
        continue;
      }
      const cursor =
        property === "text_cursor"
          ? truncatedTextCursor
          : TRUNCATED_REAL_CURSOR;
      const reading = cursorReading(
        definition.inputSchemaSource,
        property,
        cursor,
      );
      if (reading !== `value:${JSON.stringify(cursor)}`) {
        dropped.push(`${definition.name}.${property} (${reading})`);
      }
    }

    expect(
      dropped,
      `A damaged cursor read as absence restarts a caller at page one and repeats a page it has already read: ${dropped.join(", ")}.`,
    ).toEqual([]);
  });

  test("search_boe_legislation reads the decimal offsets it issues", () => {
    const definition = definitionsWithRuntimeSchema.find(
      ({ name }) => name === "search_boe_legislation",
    );
    if (definition === undefined) {
      throw new Error("search_boe_legislation is not registered");
    }
    expect(cursorReading(definition.inputSchemaSource, "cursor", "20")).toBe(
      'value:"20"',
    );
    expect(cursorReading(definition.inputSchemaSource, "cursor", "start")).toBe(
      CURSOR_READING.refused,
    );
  });

  test("every cursor is marked as an opaque cursor in the surface export, in every mode", () => {
    // The released-surface check reads the marker to take a cursor's shorter
    // bound as a transition; an unmarked cursor still fails it, so a cursor
    // declared outside cursorInput is caught here instead. Mode scoping
    // copies schemas, and cursors sit inside item objects too.
    const unmarked: string[] = [];
    let walked = 0;
    for (const mode of MCP_MODES) {
      for (const definition of listStaticMcpToolDefinitions(mode)) {
        const source =
          "inputSchemaSource" in definition
            ? definition.inputSchemaSource
            : undefined;
        if (source === undefined) {
          continue;
        }
        const exported = withOpaqueCursorMarkers(
          source,
          definition.inputSchema,
        );
        for (const { path, node } of stringCursorNodes(exported)) {
          walked += 1;
          if (node[OPAQUE_CURSOR_KEYWORD] !== true) {
            unmarked.push(`${mode} ${definition.name}${path}`);
          }
        }
      }
    }

    expect(walked).toBeGreaterThan(cursorSites.length);
    expect(
      unmarked,
      `Declare each cursor with cursorInput: ${unmarked.join(", ")}`,
    ).toEqual([]);
  });

  test("a deprecated name of a cursor is marked in the export with it", () => {
    const definition =
      ALL_MCP_TOOL_DEFINITIONS.find(
        ({ name }) => name === "read_case_law_decision",
      ) ?? panic("read_case_law_decision is not registered");
    const [listed] = toExportedMcpTools([definition], {});
    const properties = listed?.inputSchema.properties ?? {};

    expect(
      advertisedProperty(listed?.inputSchema, "matches_cursor"),
    ).toMatchObject({ [OPAQUE_CURSOR_KEYWORD]: true });
    expect(Object.hasOwn(properties, "resume_after")).toBe(true);
    expect(
      advertisedProperty(listed?.inputSchema, "resume_after"),
    ).toMatchObject({
      [OPAQUE_CURSOR_KEYWORD]: true,
    });
  });

  test("the listing a model reads carries no marker", () => {
    const marked = ALL_MCP_TOOL_DEFINITIONS.filter(({ inputSchema }) =>
      JSON.stringify(inputSchema).includes(OPAQUE_CURSOR_KEYWORD),
    ).map(({ name }) => name);

    expect(marked).toEqual([]);
  });

  test("a cursor longer than any the tool issues says to start from the first page", () => {
    const refused: string[] = [];
    for (const { definition, property } of cursorSites) {
      const node = advertisedProperty(definition.inputSchema, property);
      if (!isRecord(node) || node["type"] !== "string") {
        continue;
      }
      const maxLength = node["maxLength"];
      if (typeof maxLength !== "number") {
        refused.push(`${definition.name}.${property} (no maxLength)`);
        continue;
      }
      const parsed = v.safeParse(definition.inputSchemaSource, {
        [property]: "A".repeat(maxLength + 1),
      });
      const issue = parsed.issues?.find(
        (candidate) => v.getDotPath(candidate) === property,
      );
      if (issue?.message.includes("start from the first page") !== true) {
        refused.push(
          `${definition.name}.${property} (${issue?.message ?? "accepted"})`,
        );
      }
    }

    expect(refused).toEqual([]);
  });

  test("the walk covers the cursor properties the registry declares", () => {
    // Anti-vacuity: a name rule matching nothing would satisfy every
    // assertion above while asserting nothing at all.
    const covered = cursorSites.map(
      ({ definition, property }) => `${definition.name}.${property}`,
    );

    expect(covered.length).toBeGreaterThan(20);
    expect(covered).toContain("search_case_law.cursor");
    expect(covered).toContain("read_document.versions_cursor");
    expect(covered).toContain("search_boe_legislation.cursor");
    expect(covered).toContain("search_legislation.cursor");
    expect(covered).toContain("list_time_entries.cursor");
  });
});
