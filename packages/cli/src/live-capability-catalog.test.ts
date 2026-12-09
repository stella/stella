import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { readCapabilityCatalog } from "./capability-catalog-data.js";
import { capabilityCommandPath } from "./generate-capability-tree.js";
import { MCP_CAPABILITY_CATALOG } from "./generated/mcp-contract.js";
import { generatedRouteMap } from "./generated/route-map.js";
import {
  buildsCapabilityCommands,
  commandWords,
  parseLiveCapabilityCatalog,
  withCapabilityCommands,
} from "./live-capability-catalog.js";
import { EXIT_CODES } from "./mcp-constants.js";
import { validateFetchedToolsList } from "./registry-trust.js";
import type { RouteNode } from "./route-types.js";
import { sha256Hex } from "./sha256.js";
import {
  capabilityCommandUnavailableCause,
  commandUnavailableExitCode,
  commandUnavailableMessage,
} from "./unavailable-command.js";

const rawEntries = readCapabilityCatalog();
const catalogText = JSON.stringify(rawEntries);
const parsed = parseLiveCapabilityCatalog(catalogText, { full: true });
if (Result.isError(parsed)) {
  panic(`The exported catalog must build: ${parsed.error}`);
}
const catalog = parsed.value;

const capabilityIds = (node: RouteNode): string[] => {
  switch (node.kind) {
    case "capability-leaf":
      return [node.spec.capabilityId];
    case "leaf":
      return [];
    case "route":
      return Object.values(node.children).flatMap(capabilityIds);
    default: {
      node satisfies never;
      return panic("Unexpected command node");
    }
  }
};

const build = (argv: readonly string[]): RouteNode => {
  const built = withCapabilityCommands({
    tree: generatedRouteMap,
    catalog,
    argv,
  });
  return Result.isOk(built) ? built.value : panic(built.error);
};

describe("parseLiveCapabilityCatalog", () => {
  test("the digest is the sha256 of the exact text served", () => {
    expect(catalog.digest).toBe(sha256Hex(catalogText));
    expect(catalog.entries.length).toBeGreaterThan(200);
  });

  test("text that is not a catalog is refused with its reason", () => {
    expect(parseLiveCapabilityCatalog("{", { full: true })).toEqual(
      Result.err("capability catalog is not valid JSON"),
    );
    expect(parseLiveCapabilityCatalog("{}", { full: true })).toEqual(
      Result.err("capability catalog entries have an unexpected shape"),
    );
    const entry = rawEntries[0];
    expect(
      parseLiveCapabilityCatalog(JSON.stringify([entry, entry]), {
        full: true,
      }),
    ).toEqual(Result.err("capability catalog repeats a capability id"));
  });

  test("a catalog whose commands collide is refused when read", () => {
    const first = rawEntries.find(
      (entry): entry is Record<string, unknown> & { id: string } =>
        typeof entry === "object" &&
        entry !== null &&
        "id" in entry &&
        typeof entry.id === "string",
    );
    if (first === undefined) {
      return panic("Expected a catalog entry");
    }
    // `a.b-c` and `a.b.c` both become `capability a b-c`.
    const [domain = "", ...action] = first.id.split(".");
    const colliding = [
      { ...first, id: `${domain}.${action.join("-")}-x` },
      { ...first, id: `${domain}.${[...action, "x"].join(".")}` },
    ];
    const text = JSON.stringify(colliding);
    expect(capabilityCommandPath(colliding[0]?.id ?? "")).toEqual(
      capabilityCommandPath(colliding[1]?.id ?? ""),
    );
    const result = parseLiveCapabilityCatalog(text, { full: true });
    expect(Result.isError(result)).toBe(true);
  });
});

describe("argv-scoped capability commands", () => {
  test("a domain command builds that domain only", () => {
    const ids = capabilityIds(build(["capability", "contacts", "create"]));
    expect(ids).toContain("contacts.create");
    expect(ids.every((id) => capabilityCommandPath(id)[1] === "contacts")).toBe(
      true,
    );
  });

  test("the namespace and batch build every command; others build none", () => {
    const every = catalog.entries.filter(
      ({ transport }) =>
        transport.type !== "file-response" && transport.type !== "file-both",
    ).length;
    expect(capabilityIds(build(["capability"])).length).toBeGreaterThan(
      every / 2,
    );
    expect(capabilityIds(build(["batch", "--file", "ops.jsonl"]))).toEqual(
      capabilityIds(build(["capability"])),
    );
    expect(capabilityIds(build(["matter", "list"]))).toEqual([]);
    expect(
      capabilityIds(build(["--server", "https://x.example", "capability"])),
    ).toEqual(capabilityIds(build(["capability"])));
  });

  test("building never changes the shipped tree", () => {
    const before = JSON.stringify(generatedRouteMap);
    build(["batch"]);
    expect(JSON.stringify(generatedRouteMap)).toBe(before);
  });

  test("only capability and batch invocations read the catalog", () => {
    const reads = (argv: readonly string[]) =>
      buildsCapabilityCommands({ argv, tree: generatedRouteMap });
    expect(reads(["capability", "contacts", "create"])).toBe(true);
    expect(reads(["capability"])).toBe(true);
    expect(reads(["batch", "--file", "-"])).toBe(true);
    expect(reads(["capability", "describe", "--id", "x"])).toBe(false);
    expect(reads(["matter", "list"])).toBe(false);
    expect(commandWords(["--server=x", "capability", "a", "--", "b"])).toEqual([
      "capability",
      "a",
    ]);
  });
});

describe("capability commands without a catalog", () => {
  test("need the server, with the reason and an exit code by sign-in state", () => {
    for (const signedIn of [true, false]) {
      const cause = capabilityCommandUnavailableCause({
        argv: ["capability", "contacts", "create", "--display-name", "A"],
        tree: generatedRouteMap,
        catalog: { status: "unavailable", reason: "the server is offline" },
        signedIn,
      });
      if (cause === undefined) {
        return panic("Expected a capability command without a catalog to stop");
      }
      expect(commandUnavailableMessage(cause)).toContain(
        "the server is offline",
      );
      expect(commandUnavailableExitCode(cause)).toBe(
        signedIn ? EXIT_CODES.server : EXIT_CODES.auth,
      );
    }
  });

  test("curated capability commands and a loaded catalog are not stopped", () => {
    expect(
      capabilityCommandUnavailableCause({
        argv: ["capability", "describe", "--id", "contacts.create"],
        tree: generatedRouteMap,
        catalog: undefined,
        signedIn: false,
      }),
    ).toBeUndefined();
    expect(
      capabilityCommandUnavailableCause({
        argv: ["capability", "contacts", "create"],
        tree: generatedRouteMap,
        catalog: { status: "loaded", catalog },
        signedIn: true,
      }),
    ).toBeUndefined();
  });
});

describe("the advertised digest at the tools/list trust boundary", () => {
  const body = (meta: unknown) =>
    JSON.stringify({
      result: {
        tools: [
          {
            name: "list_matters",
            description: "d",
            inputSchema: { type: "object", properties: {} },
          },
        ],
        _meta: { [MCP_CAPABILITY_CATALOG.toolsListMetaKey]: meta },
      },
    });

  test("a sha256 hex digest is carried; anything else fails closed", () => {
    const accepted = validateFetchedToolsList(body({ digest: catalog.digest }));
    expect(accepted).toMatchObject({
      ok: true,
      capabilityCatalogDigest: catalog.digest,
    });
    for (const meta of [
      { digest: catalog.digest.toUpperCase() },
      { digest: catalog.digest.slice(1) },
      { digest: 1 },
      "digest",
    ]) {
      expect(validateFetchedToolsList(body(meta))).toEqual({
        ok: false,
        violation: "capability catalog digest is invalid",
      });
    }
  });
});
