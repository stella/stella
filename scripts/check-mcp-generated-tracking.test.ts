import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

import { trackedPaths } from "../packages/scripts/src/git-tracked-paths";
import { trackedMcpGeneratedFiles } from "./check-mcp-generated-tracking";

test("MCP generated outputs stay outside the Git index", () => {
  const tracked = trackedPaths(fileURLToPath(new URL("..", import.meta.url)));
  expect(tracked).toContain("package.json");
  expect(trackedMcpGeneratedFiles(tracked)).toEqual([]);
});

test("the tracking guard detects every MCP generated tree", () => {
  const artifacts = [
    "apps/api/src/mcp/generated/capability-dispatch/new.ts",
    "apps/api/src/mcp/generated/capability-catalog.ts",
    "apps/api/src/mcp/apps/new-app/generated/app.html.txt",
    "packages/mcp-apps/src/new-app/generated/app.html.txt",
    "packages/mcp-apps/src/shared/generated/style.css",
    "packages/mcp-apps/src/generated/bundles.ts",
  ];
  expect(
    trackedMcpGeneratedFiles([
      ...artifacts,
      "packages/mcp-apps/src/manifest.ts",
      "packages/mcp-apps/src/shared/generated/style.css.d.ts",
      "packages/mcp-apps/src/shared/generated/tsconfig.json",
    ]),
  ).toEqual(artifacts);
});
