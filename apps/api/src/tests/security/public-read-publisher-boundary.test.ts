/**
 * A read of the public corpus answers from what is stored. Nothing it can load
 * may open a connection to a publisher: the ingestion queue fetches, and a
 * reader only leaves a request.
 *
 * The import graph proves it for every module; the refusal in
 * `public-read-timeout-context.ts` holds at run time for the shared publisher
 * transport.
 */

import { describe, expect, test } from "bun:test";
import nodePath from "node:path";

import { withPublisherReadIo } from "@stll/case-law-ingestion-core/public-read-io-hook";
import { repoRelativePath } from "@stll/portable-path";

import { runWithPublicReadStatementTimeout } from "@/api/lib/legal-search/public-read-timeout-context";
import {
  apiSourceRoot,
  collectWorkspaceImportGraph,
  importChainOf,
} from "@/api/tests/api-module-graph";

const repoRoot = nodePath.resolve(apiSourceRoot, "../../..");

/** The factories a public corpus route is built with. */
const PUBLIC_ROUTE_FACTORY =
  /\bcreateSafe(?:Bounded)?Public(?:Subject(?:FollowUp)?)?Handler\b/u;
/** The declaration of an MCP tool that reads the public corpus. */
const PUBLIC_MCP_TOOL = /\breadClass: "public"/u;

const ENTRYPOINTS = {
  route: {
    glob: "handlers/{case-law,legislation,legal-resolve,sanctions,soft-law}/**/*.ts",
    declares: PUBLIC_ROUTE_FACTORY,
  },
  mcp: { glob: "mcp/*.ts", declares: PUBLIC_MCP_TOOL },
} as const;

const entrypointsOf = async ({
  glob,
  declares,
}: (typeof ENTRYPOINTS)[keyof typeof ENTRYPOINTS]): Promise<string[]> => {
  const entrypoints: string[] = [];
  for (const file of new Bun.Glob(glob).scanSync({ cwd: apiSourceRoot })) {
    const module = nodePath.resolve(apiSourceRoot, file);
    if (
      !file.endsWith(".test.ts") &&
      declares.test(await Bun.file(module).text())
    ) {
      entrypoints.push(module);
    }
  }
  return entrypoints.toSorted();
};

/**
 * Holds `search_boe_legislation`, which asks the official gazette live and says
 * so, beside the administration tools that dispatch every capability. It reads
 * no stored decision or statute.
 */
const LIVE_GAZETTE_TOOLS = "apps/api/src/mcp/research-admin-tools.ts";

/** What fetches from a publisher, or exists only to do so. */
const PUBLISHER_MODULES = [
  "apps/api/src/handlers/case-law/ingestion/adapters/",
  "apps/api/src/handlers/legislation/ingestion/",
  "apps/api/src/handlers/soft-law/adapters/",
  "apps/api/src/handlers/soft-law/publisher-access.ts",
  "apps/api/src/lib/legal-search/sk-document-backfill.ts",
  "packages/case-law-ingestion-core/src/publisher-retry.ts",
  "packages/fetch/src/publisher.ts",
] as const;

/**
 * The development preview of this tree's parser fetches its document itself.
 * Only the web decision routes may load it, so no agent-facing read can.
 */
const DEVELOPMENT_REPARSE =
  "apps/api/src/handlers/case-law/decisions/dev-reparse.ts";

// The factory module also owns the signed-in factories. Which of them built a
// route is the public route censuses' subject, not its shared imports.
const LEAVES = new Set([
  nodePath.resolve(apiSourceRoot, "lib/api-handlers.ts"),
]);

const relative = (module: string) => repoRelativePath(repoRoot, module);

const isPublisherModule = (module: string): boolean => {
  const path = relative(module);
  return PUBLISHER_MODULES.some((owner) =>
    owner.endsWith("/") ? path.startsWith(owner) : path === owner,
  );
};

const publisherChains = (importers: ReadonlyMap<string, string | null>) =>
  [...importers.keys()]
    .filter(isPublisherModule)
    .map((module) =>
      importChainOf(importers, module).map(relative).join(" <- "),
    );

describe("public reads and publishers", () => {
  test("no public corpus route can load a publisher fetch", async () => {
    const entrypoints = await entrypointsOf(ENTRYPOINTS.route);
    expect(entrypoints.map(relative)).toContain(
      "apps/api/src/handlers/case-law/public-routes.ts",
    );
    expect(entrypoints.map(relative)).toContain(
      "apps/api/src/handlers/legislation/public-routes.ts",
    );

    const importers = await collectWorkspaceImportGraph({
      entrypoints,
      leaves: LEAVES,
    });

    // The graph follows packages and reaches the read itself.
    expect([...importers.keys()].map(relative)).toEqual(
      expect.arrayContaining([
        "apps/api/src/handlers/case-law/decisions/get-deferred-document.ts",
        "packages/fetch/src/index.ts",
        DEVELOPMENT_REPARSE,
      ]),
    );
    expect(publisherChains(importers)).toEqual([]);
  });

  test("no public corpus MCP tool can load a publisher fetch", async () => {
    const declared = await entrypointsOf(ENTRYPOINTS.mcp);
    const entrypoints = declared.filter(
      (module) => relative(module) !== LIVE_GAZETTE_TOOLS,
    );
    expect(declared).toHaveLength(entrypoints.length + 1);
    expect(entrypoints.map(relative)).toEqual(
      expect.arrayContaining([
        "apps/api/src/mcp/stella-tools.ts",
        "apps/api/src/mcp/verify-quote-tools.ts",
      ]),
    );

    const importers = await collectWorkspaceImportGraph({
      entrypoints,
      leaves: LEAVES,
    });

    expect([...importers.keys()].map(relative)).toContain(
      "apps/api/src/handlers/case-law/decisions/get-deferred-document.ts",
    );
    expect(publisherChains(importers)).toEqual([]);
    expect([...importers.keys()].map(relative)).not.toContain(
      DEVELOPMENT_REPARSE,
    );
  });

  test("the queue itself loads the publisher fetch the graph looks for", async () => {
    const importers = await collectWorkspaceImportGraph({
      entrypoints: [
        nodePath.resolve(
          apiSourceRoot,
          "handlers/case-law/ingestion/adapters/deferred-document-processors.ts",
        ),
      ],
      leaves: LEAVES,
    });

    expect(
      [...importers.keys()].filter(isPublisherModule).map(relative),
    ).toEqual(
      expect.arrayContaining([
        "apps/api/src/lib/legal-search/sk-document-backfill.ts",
        "packages/case-law-ingestion-core/src/publisher-retry.ts",
      ]),
    );
  });

  test("a public read that reaches the publisher transport is refused before it fetches", async () => {
    let opened = 0;
    const request = async () =>
      await withPublisherReadIo(async () => {
        opened += 1;
        return await Promise.resolve("sent");
      });

    const refused = await runWithPublicReadStatementTimeout(
      { budgetMs: 1000 },
      async () => await request().then(String).catch(String),
    );

    expect(refused).toContain("A public read reached for a publisher");
    expect(opened).toBe(0);
    // Ingestion runs outside every public read and keeps its transport.
    expect(await request()).toBe("sent");
    expect(opened).toBe(1);
  });
});
