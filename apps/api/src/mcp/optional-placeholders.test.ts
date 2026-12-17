import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import {
  AGENT_INPUT_ABSENCE,
  AGENT_INPUT_ABSENCE_KEY,
  AGENT_INPUT_NORMALIZATION_KEY,
  AGENT_INPUT_NORMALIZATION_KIND,
} from "@stll/agent-input";

import { isRecord, isUnknownArray } from "@/api/lib/type-guards";
import { normalizeObjectInputAtBoundary } from "@/api/mcp/input-normalization";
import { boundaryInputSchema } from "@/api/mcp/opaque-cursor-markers";
import { ALL_MCP_TOOL_DEFINITIONS } from "@/api/mcp/static-tool-definitions";
import {
  inputPathName,
  inputPropertiesOf,
  type InputProperty,
  type InputStep,
} from "@/api/tests/mcp/input-schema-walk";

/**
 * Census: a placeholder is read as left out only where the property says that
 * leaving it out filters nothing.
 *
 * A filled-in form sends "all", "-" or "none" for a property its caller is not
 * setting. Where absence means no filter, that has one meaning. Anywhere else
 * absence means something the caller did not say (a default, today's wording,
 * the first page), so the property asks. This walks every optional property of
 * every read tool, of every kind and at every depth, so a new one is closed
 * until it declares otherwise.
 */

type ToolProperty = InputProperty & {
  tool: (typeof ALL_MCP_TOOL_DEFINITIONS)[number];
};

const OPTIONAL_PROPERTIES: ToolProperty[] = ALL_MCP_TOOL_DEFINITIONS.filter(
  ({ access }) => access === "read",
).flatMap((tool) => {
  const root = boundaryInputSchema(tool);
  return inputPropertiesOf({ schema: root, root })
    .filter(({ presence }) => presence === "optional")
    .map((property) => ({ ...property, tool }));
});

const nameOf = ({ tool, path }: ToolProperty): string =>
  `${tool.name}.${inputPathName(path)}`;

/** The arguments that send `leaf` at `path` and nothing else. */
const sending = (path: readonly InputStep[], leaf: unknown): unknown => {
  let value = leaf;
  for (const step of path.toReversed()) {
    value = step.type === "item" ? [value] : { [step.name]: value };
  }
  return value;
};

/** What stands at `path`; undefined where the key was left out. */
const valueAt = (value: unknown, path: readonly InputStep[]): unknown => {
  let node = value;
  for (const step of path) {
    if (step.type === "item") {
      node = isUnknownArray(node) ? node.at(0) : undefined;
    } else {
      node = isRecord(node) ? node[step.name] : undefined;
    }
  }
  return node;
};

type Reading = "asked" | "dropped" | "kept";

/**
 * How a call reads `placeholder` in one property: the boundary first, then the
 * schema the handler parses with, since either can leave a property out.
 */
const readingOf = (
  { tool, path }: ToolProperty,
  placeholder: string,
): Reading => {
  const args = sending(path, placeholder);
  const normalized = normalizeObjectInputAtBoundary({
    access: tool.access,
    tool,
    value: isRecord(args) ? args : panic("A property path starts at an object"),
  });
  if (!normalized.ok) {
    return "asked";
  }
  if (valueAt(normalized.value, path) === undefined) {
    return "dropped";
  }
  if (!("inputSchemaSource" in tool)) {
    return "kept";
  }
  const parsed = v.safeParse(tool.inputSchemaSource, normalized.value);
  const dotted = path
    .map((step) => (step.type === "item" ? "0" : step.name))
    .join(".");
  const refused = parsed.issues?.some((issue) => {
    const at = v.getDotPath(issue);
    return at === dotted || at?.startsWith(`${dotted}.`) === true;
  });
  if (refused === true) {
    return "asked";
  }
  return valueAt(parsed.output, path) === undefined ? "dropped" : "kept";
};

const absenceOf = ({ nodes }: ToolProperty): unknown =>
  nodes
    .map((node) => {
      const kind = node[AGENT_INPUT_NORMALIZATION_KEY];
      return isRecord(kind) &&
        kind["kind"] === AGENT_INPUT_NORMALIZATION_KIND.filter
        ? AGENT_INPUT_ABSENCE.noFilter
        : node[AGENT_INPUT_ABSENCE_KEY];
    })
    .find((absence) => absence !== undefined);

/** Words for "no value", the empty id, and the ends of time a form fills in. */
const PLACEHOLDERS = [
  "all",
  "any",
  "none",
  "null",
  "-",
  " ",
  "00000000-0000-0000-0000-000000000000",
  "0001-01-01",
  "9999-12-31",
] as const;

/** A description telling the caller what the tool does without the property. */
const STATES_A_DEFAULT =
  /\bdefaults?\b|\bomit(?:ted)?:|\b(?:if|when) omitted/iu;

describe("placeholders in optional properties of read tools", () => {
  test("a property that does not declare no_filter never drops one", () => {
    const dropped = OPTIONAL_PROPERTIES.filter(
      (property) => absenceOf(property) !== AGENT_INPUT_ABSENCE.noFilter,
    ).flatMap((property) =>
      PLACEHOLDERS.filter(
        (placeholder) => readingOf(property, placeholder) === "dropped",
      ).map((placeholder) => `${nameOf(property)} <- "${placeholder}"`),
    );

    expect(OPTIONAL_PROPERTIES.length).toBeGreaterThan(0);
    expect(
      dropped,
      `These properties read a placeholder as left out without saying what that means: ${dropped.join(", ")}. Where leaving one out filters nothing, declare inputAbsence: { <path>: "no_filter" }; anywhere else let it ask.`,
    ).toEqual([]);
  });

  test("a property that declares no_filter reads one as left out", () => {
    const refused = OPTIONAL_PROPERTIES.filter(
      (property) =>
        absenceOf(property) === AGENT_INPUT_ABSENCE.noFilter &&
        readingOf(property, "all") !== "dropped",
    ).map(nameOf);

    expect(refused).toEqual([]);
  });

  test("a default a description states is declared in the schema", () => {
    const undeclared = OPTIONAL_PROPERTIES.filter((property) => {
      const description = property.nodes.at(0)?.["description"];
      return (
        typeof description === "string" &&
        STATES_A_DEFAULT.test(description) &&
        !property.nodes.some((node) => "default" in node) &&
        absenceOf(property) !== AGENT_INPUT_ABSENCE.derived
      );
    }).map(
      (property) =>
        `${nameOf(property)}: ${String(property.nodes.at(0)?.["description"])}`,
    );

    expect(
      undeclared,
      `Declare each default in the schema, or inputAbsence: { <path>: "derived" } where it depends on the call or the day:\n${undeclared.join("\n")}`,
    ).toEqual([]);
  });
});
