import { Glob } from "bun";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { parseSource, walk } from "@stll/scripts/src/syntax-tree";

const repoRoot = path.resolve(import.meta.dir, "../../../../..");

const WATCHED_IDENTIFIERS = new Set([
  "accessibleWorkspaces",
  "getAccessibleWorkspaces",
]);
const FAST_MATCH = /\b(?:accessibleWorkspaces|getAccessibleWorkspaces)\b/u;

/**
 * Production files permitted to reference `accessibleWorkspaces` or
 * `getAccessibleWorkspaces` directly.
 *
 * The unfiltered workspace list includes `deleting` workspaces and exists for
 * auth macros, session scoping, and helpers that explicitly filter by status
 * (for example via `usableWorkspaceIds`). New features must use
 * `getActiveWorkspaceIds()` / `activeWorkspaceIds` instead. Remove entries here
 * as files stop reading the unfiltered list.
 */
const ALLOWED_ACCESSIBLE_WORKSPACES_FILES = [
  "apps/api/src/handlers/chat/browser-downloads/local-run.ts",
  "apps/api/src/handlers/chat/document-calls/claim.ts",
  "apps/api/src/handlers/chat/mcp-apps/call-tool.ts",
  "apps/api/src/handlers/chat/send-message.ts",
  "apps/api/src/handlers/chat/skill-availability/list.ts",
  "apps/api/src/handlers/chat/skill-availability/offered-tools.ts",
  "apps/api/src/handlers/chat/tools/registry-adapter/current-execution-context.ts",
  "apps/api/src/handlers/chat/tools/registry-adapter/mcp-chat-context.ts",
  "apps/api/src/handlers/chat/turns/steer.ts",
  "apps/api/src/handlers/memories/authorization.ts",
  "apps/api/src/handlers/memories/bulk.ts",
  "apps/api/src/handlers/memories/create-firm.ts",
  "apps/api/src/handlers/memories/create.ts",
  "apps/api/src/handlers/memories/delete.ts",
  "apps/api/src/handlers/memories/erase.ts",
  "apps/api/src/handlers/memories/list.ts",
  "apps/api/src/handlers/memories/update.ts",
  "apps/api/src/lib/auth.ts",
  "apps/api/src/lib/auth/member-caller.ts",
  "apps/api/src/lib/memory/persist-explicit-memory.ts",
  "apps/api/src/lib/workspaces/authorized-workspace-ids.ts",
  "apps/api/src/mcp/capability-context.ts",
  "apps/api/src/mcp/context.ts",
  "apps/api/src/mcp/memory-tools.ts",
  "apps/api/src/mcp/workspace-session-scope.ts",
] as const;

const isProductionSource = (file: string) =>
  !file.endsWith(".test.ts") &&
  !file.endsWith(".test.tsx") &&
  !file.includes("/tests/") &&
  !file.includes("/__fixtures__/");

const referencesAccessibleWorkspaces = (
  fileName: string,
  source: string,
): boolean => {
  if (!FAST_MATCH.test(source)) {
    return false;
  }
  const parsed = parseSource(fileName, source);
  let found = false;
  walk(parsed.program, (node) => {
    if (found) {
      return "skip-children";
    }
    if (node.type === "Identifier" && WATCHED_IDENTIFIERS.has(node.name)) {
      found = true;
      return "skip-children";
    }
    return undefined;
  });
  return found;
};

const collectAccessibleWorkspacesFiles = (): string[] => {
  const matched: string[] = [];
  for (const file of new Glob("apps/api/src/**/*.{ts,tsx}").scanSync({
    cwd: repoRoot,
  })) {
    if (!isProductionSource(file)) {
      continue;
    }
    const source = readFileSync(path.join(repoRoot, file), "utf-8");
    if (referencesAccessibleWorkspaces(file, source)) {
      matched.push(file);
    }
  }
  return matched.toSorted();
};

describe("accessibleWorkspaces census", () => {
  test("no new production file references accessibleWorkspaces or getAccessibleWorkspaces outside the allowlist", () => {
    const actual = collectAccessibleWorkspacesFiles();
    const allowed = new Set<string>(ALLOWED_ACCESSIBLE_WORKSPACES_FILES);
    const actualSet = new Set(actual);

    const violations = actual.filter((file) => !allowed.has(file));
    const stale = ALLOWED_ACCESSIBLE_WORKSPACES_FILES.filter(
      (file) => !actualSet.has(file),
    );

    expect({ violations, stale }).toEqual({ violations: [], stale: [] });
  });

  test("ignores comments and string literals, and catches real references including URLs and block-comment tokens", () => {
    expect(
      referencesAccessibleWorkspaces(
        "fixture.ts",
        "// Never use accessibleWorkspaces or getAccessibleWorkspaces here\nconst ids = ctx.activeWorkspaceIds;",
      ),
    ).toBe(false);
    expect(
      referencesAccessibleWorkspaces(
        "fixture.ts",
        "/* accessibleWorkspaces */ export const label = 'getAccessibleWorkspaces';",
      ),
    ).toBe(false);
    expect(
      referencesAccessibleWorkspaces(
        "fixture.ts",
        'const u = "https://x"; f(ctx.accessibleWorkspaces);',
      ),
    ).toBe(true);
    expect(
      referencesAccessibleWorkspaces(
        "fixture.ts",
        'const g = "a/**"; f(ctx.accessibleWorkspaces); const h = "b/**/c";',
      ),
    ).toBe(true);
    expect(
      referencesAccessibleWorkspaces(
        "fixture.ts",
        "const ws = await getAccessibleWorkspaces(); query(ws.map(({ id }) => id));",
      ),
    ).toBe(true);
  });
});
