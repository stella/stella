import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule";

const RULE = "mutation-writes-type-only";

test("a production web module reads the mutation writes only as a type", async () => {
  expect(
    await lintSingleRule(
      RULE,
      [
        'import { RESOURCE_MUTATION_WRITES } from "@/lib/workspace-realtime-writes";',
        'import * as writes from "../lib/workspace-realtime-writes";',
        'const later = import("@/lib/workspace-realtime-writes");',
        'export { RESOURCE_MUTATION_WRITES as W } from "@/lib/workspace-realtime-writes";',
        'import type { RESOURCE_MUTATION_WRITES as Writes } from "@/lib/workspace-realtime-writes";',
        'import { RESOURCE_MUTATION_CONTRACTS } from "@/lib/workspace-realtime";',
      ].join("\n"),
      { cwd: "scratch", sourcePath: "apps/web/src/features/planted.ts" },
    ),
  ).toEqual([1, 2, 3, 4]);
});
