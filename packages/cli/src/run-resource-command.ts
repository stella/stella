// Executor for the generated `reference` resource commands (spec 051 S5.4).
// `reference list` enumerates `resources/list` as a table; `reference show
// <name>` reads the resource's fixed URI via `resources/read` and prints
// `contents[0].text`, honoring `--output`. Resources are public (no scope
// precheck); an unknown resource (server `resources/read` rejection) is exit 6.

import { Result } from "better-result";

import type { Context } from "./context.js";
import { SEARCH_PAGE_END } from "./generated/mcp-contract.js";
import {
  listResources,
  type McpClientError,
  readResource,
} from "./mcp-client.js";
import {
  EXIT_CODES,
  type ExitCode,
  mapHttpStatusExit,
} from "./mcp-constants.js";
import {
  type OutputFormat,
  renderResult,
  terminalWidth,
  type Writers,
} from "./output.js";
import type { ResourceLeafSpec } from "./resource-types.js";
import {
  readOutputFormat,
  renderClientError,
  RESERVED_FLAG_KEYS,
  writersFor,
} from "./run-leaf-command.js";

type LeafFlags = Record<string, unknown>;

const REFERENCE_COLUMNS = ["name", "title", "mimeType"] as const;

/** Resources fail only with unknown-URI: any rpc/404 maps to not-found (spec S4). */
const mapResourceErrorExit = (error: McpClientError): ExitCode => {
  if (error.kind === "rpc") {
    return EXIT_CODES.notFound;
  }
  if (error.kind === "http") {
    return mapHttpStatusExit(error.httpStatus);
  }
  return EXIT_CODES.server;
};

const runList = async ({
  context,
  serverUrl,
  token,
  format,
  writers,
}: {
  context: Context;
  serverUrl: string;
  token: string;
  format: OutputFormat;
  writers: Writers;
}): Promise<void> => {
  const result = await listResources({ serverUrl, token });
  if (Result.isError(result)) {
    if (result.error.admission !== undefined) {
      renderClientError({ context, error: result.error, writers, format });
      return;
    }
    writers.stderr(`${result.error.message}\n`);
    context.process.exitCode = mapResourceErrorExit(result.error);
    return;
  }
  const items = result.value.resources;
  renderResult({
    width: terminalWidth(context),
    plan: {
      kind: "page",
      itemsKey: "resources",
      items,
      payload: { resources: items },
      nextCursor: null,
      // The resource list is read whole in one answer.
      end: SEARCH_PAGE_END.COMPLETE,
      columns: REFERENCE_COLUMNS,
    },
    format,
    writers,
    allActive: false,
  });
};

const runShow = async ({
  context,
  spec,
  serverUrl,
  token,
  format,
  writers,
}: {
  context: Context;
  spec: Extract<ResourceLeafSpec, { kind: "show" }>;
  serverUrl: string;
  token: string;
  format: OutputFormat;
  writers: Writers;
}): Promise<void> => {
  const result = await readResource({ serverUrl, token, uri: spec.uri });
  if (Result.isError(result)) {
    if (result.error.admission !== undefined) {
      renderClientError({ context, error: result.error, writers, format });
      return;
    }
    writers.stderr(`${result.error.message}\n`);
    context.process.exitCode = mapResourceErrorExit(result.error);
    return;
  }
  const text = result.value.contents.at(0)?.text ?? "";
  renderResult({
    plan: { kind: "windowed-text", text, nextCursor: null },
    format,
    writers,
    allActive: false,
  });
};

/** Run one generated `reference` command end to end (spec 051 S5.4). */
export const runResourceCommand = async ({
  context,
  flags,
  spec,
}: {
  context: Context;
  flags: LeafFlags;
  spec: ResourceLeafSpec;
}): Promise<void> => {
  const writers = writersFor(context);
  const { serverUrl, token } = context;
  if (serverUrl === undefined || token === undefined) {
    writers.stderr("Not signed in. Run 'stella auth login' to authenticate.\n");
    context.process.exitCode = EXIT_CODES.auth;
    return;
  }

  if (spec.kind === "list") {
    await runList({
      context,
      serverUrl,
      token,
      format: readOutputFormat(flags, context),
      writers,
    });
    return;
  }

  // `reference show` prints the resource text raw by default (like windowed-text
  // tool output); only an explicit --json/--output json wraps it (spec S5.4).
  const explicitJson =
    flags[RESERVED_FLAG_KEYS.json] === true ||
    flags[RESERVED_FLAG_KEYS.output] === "json";
  await runShow({
    context,
    spec,
    serverUrl,
    token,
    format: explicitJson ? "json" : "table",
    writers,
  });
};
