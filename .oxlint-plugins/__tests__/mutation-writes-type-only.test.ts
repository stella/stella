import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule";

const RULE = "mutation-writes-type-only";

test("a production web module reads the mutation writes only as a type", async () => {
  expect(
    await lintSingleRule(
      RULE,
      [
        'import { RESOURCE_MUTATION_WRITES } from "@/lib/workspaces/realtime-mutation-writes";',
        'import * as writes from "../lib/workspaces/realtime-mutation-writes";',
        'const later = import("@/lib/workspaces/realtime-mutation-writes");',
        'export { RESOURCE_MUTATION_WRITES as W } from "@/lib/workspaces/realtime-mutation-writes";',
        'import type { RESOURCE_MUTATION_WRITES as Writes } from "@/lib/workspaces/realtime-mutation-writes";',
        'import { RESOURCE_MUTATION_CONTRACTS } from "@/lib/workspace-realtime";',
      ].join("\n"),
      { cwd: "scratch", sourcePath: "apps/web/src/features/planted.ts" },
    ),
  ).toEqual([1, 2, 3, 4]);
});

test("type-only reads of the mutation writes stay clean", async () => {
  expect(
    await lintSingleRule(
      RULE,
      [
        'import type { RESOURCE_MUTATION_WRITES } from "@/lib/workspaces/realtime-mutation-writes";',
        'export type { RESOURCE_MUTATION_WRITES as Writes } from "@/lib/workspaces/realtime-mutation-writes";',
        "export type WriteNames = keyof typeof RESOURCE_MUTATION_WRITES;",
      ].join("\n"),
      { cwd: "scratch", sourcePath: "apps/web/src/lib/workspace-realtime.ts" },
    ),
  ).toEqual([]);
});
