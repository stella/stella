import { describe, expect, test } from "bun:test";

import { MCP_MODES } from "@/api/mcp/constants";
import { toMcpTools } from "@/api/mcp/gateway/list-tools";
import { listServedMcpToolDefinitions } from "@/api/mcp/static-tool-definitions";
import { MCP_STATIC_TOOL_NAMES } from "@/api/mcp/static-tool-names";
import type { McpToolName } from "@/api/mcp/static-tool-names";
import { isMcpToolVisibleTo } from "@/api/mcp/tool-visibility";
import type { McpToolAudience } from "@/api/mcp/tool-visibility";

import { TOOL_ROUTES } from "./tool-routes";

const AUDIENCES = [
  "model",
  "app",
] as const satisfies readonly McpToolAudience[];

const isToolName = (name: string): name is McpToolName =>
  Object.hasOwn(TOOL_ROUTES, name);

const SURFACES = [
  ...MCP_MODES.map((mode) => ({ label: mode, mode, session: {} })),
  {
    label: "agent run",
    mode: "default",
    session: { sessionCredentialType: "agent_run" },
  },
] as const;

/** Each listing a client can see: a surface, as one audience reads it. */
const listings = SURFACES.flatMap(({ label, mode, session }) => {
  const definitions = listServedMcpToolDefinitions({ mode, session });
  const descriptions = new Map(
    toMcpTools(definitions, { mode }).map(({ name, description }) => [
      name,
      description ?? "",
    ]),
  );
  return AUDIENCES.map((audience) => ({
    listing: `${label}/${audience}`,
    tools: definitions.flatMap((definition) =>
      isMcpToolVisibleTo(definition, audience) && isToolName(definition.name)
        ? [
            {
              name: definition.name,
              description: descriptions.get(definition.name) ?? "",
            },
          ]
        : [],
    ),
  }));
});

const routes = Object.entries(TOOL_ROUTES).flatMap(([tool, toolRoutes]) =>
  isToolName(tool) ? toolRoutes.map((route) => ({ tool, ...route })) : [],
);

const normalized = (text: string) =>
  ` ${text.toLowerCase().replaceAll(/[^\p{L}\p{N}]+/gu, " ")} `;

// A phrase as a name or a description writes it: its last word may be plural.
const states = (text: string, phrase: string): boolean => {
  const words = phrase.split(" ");
  const last = words.at(-1) ?? "";
  const stem = words.slice(0, -1).join(" ");
  const prefix = stem === "" ? "" : `${stem} `;
  return [last, `${last}s`, last.replace(/y$/u, "ies")].some((form) =>
    normalized(text).includes(` ${prefix}${form} `),
  );
};

describe("tool routing table", () => {
  test("names every static tool, so a new tool adds its routes", () => {
    expect(Object.keys(TOOL_ROUTES).toSorted()).toEqual(
      [...MCP_STATIC_TOOL_NAMES].toSorted(),
    );
  });

  test("no two tools a listing shows share an intent", () => {
    const shared = listings.flatMap(({ listing, tools }) => {
      // A row repeated on one tool counts twice, so it is reported too.
      const owners = new Map<string, string[]>();
      for (const { name } of tools) {
        for (const { intent } of TOOL_ROUTES[name]) {
          const key = `${intent.verb} / ${intent.entity} / ${intent.selector}`;
          owners.set(key, [...(owners.get(key) ?? []), name]);
        }
      }
      return [...owners].flatMap(([intent, names]) =>
        names.length > 1 ? [`${listing}: ${intent}: ${names.join(", ")}`] : [],
      );
    });
    expect(
      shared,
      "Two tools a client sees together answer the same intent, so nothing in the listing tells them apart. Narrow one tool's verb, entity or selector, or merge the tools.",
    ).toEqual([]);
  });

  test("each loser competes in a listing with the tool that wins", () => {
    const apart = routes.flatMap(({ tool, loser, request }) =>
      tool !== loser &&
      listings.some(({ tools }) =>
        [tool, loser].every((name) =>
          tools.some((entry) => entry.name === name),
        ),
      )
        ? []
        : [`${tool} over ${loser}: ${request}`],
    );
    expect(
      apart,
      "A route's loser is the tool itself or never listed beside it, so the route tests no choice. Name the nearest tool a client sees with this one.",
    ).toEqual([]);
  });

  test("each tool states its verb and entity in every listing that shows it", () => {
    const unstated = listings.flatMap(({ listing, tools }) =>
      tools.flatMap(({ name, description }) =>
        TOOL_ROUTES[name].flatMap(({ intent }) =>
          [intent.verb, intent.entity].flatMap((phrase) =>
            states(`${name} ${description}`, phrase)
              ? []
              : [`${listing}: ${name} does not state "${phrase}"`],
          ),
        ),
      ),
    );
    expect(
      unstated,
      "A tool's name and description do not say what its routes claim, so a client reading the listing cannot route the request there. Say the verb and the entity in the description, or correct the route.",
    ).toEqual([]);
  });

  test("a route's request is a sentence", () => {
    expect(
      routes.filter(({ request }) => request.trim().split(/\s+/u).length < 5),
    ).toEqual([]);
  });
});
