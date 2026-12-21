import type { JSONSchema } from "@tanstack/ai";
import { panic } from "better-result";

import { AGENT_INPUT_NORMALIZATION_KEY } from "@stll/agent-input";
import {
  CHAT_REF_TOKEN_PREFIX,
  chatRefTokenSchema,
} from "@stll/api-contract/chat-ref-token";

import { toJsonSchema } from "@/api/lib/json-schema/valibot-to-json-schema";
import { isRecord, isUnknownArray } from "@/api/lib/type-guards";
import type { McpToolInputSchema } from "@/api/mcp/tool-types";

import { parseInputRefPath } from "./input-ref-path";
import type { InputRefParam } from "./ref-field-map";

/**
 * The MCP registry stores each tool's input as a plain JSON Schema object
 * (`McpTool["inputSchema"]`). code-mode's `toolDefinition` types `inputSchema`
 * as `SchemaInput`, whose plain-JSON-Schema branch is a nominally distinct
 * interface, so the two JSON-Schema *types* do not unify structurally even
 * though the value is a valid JSON Schema. Rebuilding the JSON value avoids an
 * assertion while removing Stella's server-only normalization annotation. The
 * annotation's generated guidance remains in `description`; execution reads
 * the canonical MCP schema directly. Shared by the read projection
 * (`chat-code-mode.ts`) and the write projection (`registry-write-tools.ts`) so
 * this stays the single conversion boundary.
 */
const copyJsonValue = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map((item: unknown) => copyJsonValue(item));
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).flatMap(([key, nested]) =>
        key === AGENT_INPUT_NORMALIZATION_KEY
          ? []
          : [[key, copyJsonValue(nested)] as const],
      ),
    );
  }
  return value;
};

// Position variants share a path and nullable inputs wrap the string in
// anyOf. Keep null and every surrounding constraint on the detached copy.
const projectRef = (schema: unknown, { kind, param }: InputRefParam) => {
  const segments = parseInputRefPath(param);
  let matches = 0;
  const visit = (node: unknown, depth: number): void => {
    if (!isRecord(node)) {
      return;
    }
    for (const key of ["anyOf", "oneOf", "allOf"]) {
      const variants = node[key];
      if (isUnknownArray(variants)) {
        for (const variant of variants) {
          visit(variant, depth);
        }
      }
    }
    const segment = segments.at(depth);
    if (segment) {
      const properties = node["properties"];
      if (!isRecord(properties)) {
        return;
      }
      const child = properties[segment.key];
      visit(
        segment.each && isRecord(child) ? child["items"] : child,
        depth + 1,
      );
      return;
    }
    const type = node["type"];
    if (
      type !== "string" &&
      !(isUnknownArray(type) && type.includes("string"))
    ) {
      return;
    }
    matches++;
    delete node["minLength"];
    delete node["maxLength"];
    delete node["format"];
    node["pattern"] = toJsonSchema(chatRefTokenSchema(kind)).pattern;
    const token = `${CHAT_REF_TOKEN_PREFIX[kind]}_N`;
    const detail = node["description"];
    if (typeof detail !== "string") {
      node["description"] = token;
      return;
    }
    const projected = detail.replace(/\b(?:uuid|id)\b/giu, () => token);
    node["description"] =
      projected === detail ? `${token} — ${detail}` : projected;
  };
  visit(schema, 0);
  if (matches === 0) {
    panic(`No string input for declared ${kind} ref at ${param}`);
  }
};

type ChatInputPolicy = {
  inputRefs: readonly InputRefParam[];
  unavailableInputParams?: readonly string[] | undefined;
};

export const toToolInputSchema = (
  schema: McpToolInputSchema,
  {
    inputRefs,
    unavailableInputParams: excludedTopLevelProperties,
  }: ChatInputPolicy,
): JSONSchema => {
  const converted: JSONSchema = Object.fromEntries(
    Object.entries(schema).map(([key, value]) => [key, copyJsonValue(value)]),
  );
  for (const ref of inputRefs) {
    projectRef(converted, ref);
  }
  if (excludedTopLevelProperties === undefined) {
    return converted;
  }
  const excluded = new Set(excludedTopLevelProperties);
  if (converted.properties !== undefined) {
    converted.properties = Object.fromEntries(
      Object.entries(converted.properties).filter(
        ([name]) => !excluded.has(name),
      ),
    );
  }
  if (converted.required !== undefined) {
    converted.required = converted.required.filter(
      (required) => !excluded.has(required),
    );
  }
  return converted;
};
