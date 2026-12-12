import { panic } from "better-result";
import { fileURLToPath } from "node:url";

import { trackedPaths } from "../packages/scripts/src/git-tracked-paths.ts";

export const trackedMcpGeneratedFiles = (files: readonly string[]) =>
  files.filter(
    (file) =>
      ![
        "packages/mcp-apps/src/shared/generated/style.css.d.ts",
        "packages/mcp-apps/src/shared/generated/tsconfig.json",
      ].includes(file) &&
      (file.startsWith("apps/api/src/mcp/generated/") ||
        /^apps\/api\/src\/mcp\/apps\/[^/]+\/generated\//u.test(file) ||
        /^packages\/mcp-apps\/src\/(?:[^/]+\/)?generated\//u.test(file)),
  );

export const checkMcpGeneratedTracking = (root: string) => {
  const files = trackedMcpGeneratedFiles(trackedPaths(root));
  if (files.length > 0) {
    panic(`MCP generated outputs must stay untracked:\n${files.join("\n")}`);
  }
  console.log("MCP generated outputs are untracked");
};

if (import.meta.main) {
  checkMcpGeneratedTracking(fileURLToPath(new URL("..", import.meta.url)));
}
