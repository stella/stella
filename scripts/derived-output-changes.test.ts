import { expect, test } from "bun:test";

import { derivedOutputChanges } from "./derived-output-changes";
import { GENERATORS, globWitness } from "./generated-files";

const derived = GENERATORS.filter(({ outputKind }) => outputKind === "derived");

test("each named source of a derived generator marks all of its outputs", () => {
  const checked = new Set<string>();
  for (const { id, inputs, outputs } of derived) {
    for (const input of inputs.filter((glob) => !/[*!?{[]/u.test(glob))) {
      const isRewritten = derivedOutputChanges([input]);
      for (const output of outputs) {
        expect(isRewritten(globWitness(output)), `${input} -> ${output}`).toBe(
          true,
        );
      }
      checked.add(id);
    }
  }
  for (const id of [
    "capability-runtime",
    "cli-runtime",
    "mcp-app-bundles",
    "mcp-app-contracts",
  ]) {
    expect(checked).toContain(id);
  }
});

test.each([
  ["apps/web/src/i18n/namespaces/chat/en.json", true, true],
  ["packages/ui/src/components/button.tsx", true, true],
  // Read by the runtime's generator only.
  ["packages/transactional/emails/invite.tsx", true, false],
  ["apps/api/src/handlers/tasks/create.test.ts", false, false],
  ["scripts/guard-rollouts/no-document-redirect.json", false, false],
  ["apps/mobile/src/screen.tsx", false, false],
])("%s rewrites the runtime: %p, the app bundles: %p", (file, runtime, app) => {
  const isRewritten = derivedOutputChanges([file]);
  expect(
    isRewritten("apps/api/src/mcp/generated/capability-dispatch/tasks.ts"),
  ).toBe(runtime);
  expect(
    isRewritten("packages/mcp-apps/src/decision-reader/generated/app.js.txt"),
  ).toBe(app);
  expect(isRewritten("apps/api/src/handlers/tasks/create.ts")).toBe(false);
});
