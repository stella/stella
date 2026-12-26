import { expect, test } from "bun:test";
import * as v from "valibot";

import {
  MAX_REQUEST_TIMEOUT_MS,
  mcpCliAnnotationSchema,
} from "./generated/mcp-cli-annotation.js";
import { MCP_CLI_TOOL_SCOPES } from "./generated/mcp-contract.js";
import type { ToolAnnotation } from "./route-types.js";

const schema = mcpCliAnnotationSchema(MCP_CLI_TOOL_SCOPES);

test("the snapshot decoder retains every optional CLI annotation", () => {
  const annotation = {
    command: ["documents", "inspect"],
    scope: "read",
    additionalScopes: ["search"],
    requestTimeoutMs: MAX_REQUEST_TIMEOUT_MS,
    excluded: true,
    feature: "documents",
    featureId: "document-inspection",
    itemsKey: "items",
    columns: ["title"],
    windowedText: { textPath: "document.text" },
    paginationless: true,
    perEntryCursor: true,
    downloadable: true,
    inputOnly: ["mode"],
    discriminator: {
      prop: "mode",
      subcommands: {
        text: {
          command: "text",
          destructive: false,
          include: ["id"],
          required: ["id"],
        },
      },
    },
    flagRename: { documentId: "document" },
    localFileBase64Prop: "content",
    confirmPassthrough: true,
    composite: {
      summary: ["total"],
      sections: [{ title: "Items", rows: "items", columns: ["title"] }],
    },
  } satisfies Required<ToolAnnotation>;
  expect(v.parse(schema, annotation)).toStrictEqual(annotation);
  expect(v.parse(schema, { command: [] })).toStrictEqual({ command: [] });
});

test("codegen rejects unsupported fields, scopes and malformed projections", () => {
  for (const change of [
    { unknownField: true },
    { scope: "unregistered" },
    { requestTimeoutMs: MAX_REQUEST_TIMEOUT_MS + 1 },
    { composite: { summary: [], sections: [] } },
    { windowedText: { textPath: "" } },
  ]) {
    expect(
      v.safeParse(schema, { command: ["inspect"], ...change }).success,
    ).toBe(false);
  }
});

test("every registry annotation survives CLI parsing unchanged", async () => {
  const snapshot: unknown = await Bun.file(
    new URL("generated/registry-snapshot.json", import.meta.url),
  ).json();
  const entries = v.parse(v.array(v.object({ cli: v.unknown() })), snapshot);
  expect(entries.length).toBeGreaterThan(0);
  for (const { cli } of entries) {
    expect(cli).toStrictEqual(v.parse(schema, cli));
  }
});
