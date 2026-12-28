import { afterEach, expect, mock, spyOn, test } from "bun:test";

import { createTestState } from "@stll/test-state";
import { stellaToast } from "@stll/ui/toast";

import { env } from "@/env";

import { openCaseLawDecision } from "./case-law-open";
import { openPublicLawLink } from "./public-law-open";

const state = createTestState({ file: import.meta.path, config: env });

afterEach(() => mock.restore());

// What a link opens once public law is launched is run in
// legal-citation-link.dom.test.tsx.
test("before public law is launched, a law link in a chat reads and opens nothing and says it is coming", async () => {
  // Development always serves public law, and Bun's tests run in it; an empty
  // value turns that off. The flag was read when the module loaded, perhaps by
  // an earlier file, so the value it gave is what is set here. Both are put
  // back after the test.
  state.setEnv("DEV", "");
  state.setConfig("VITE_PUBLIC_LAW_ENABLED", false);
  const request = spyOn(globalThis, "fetch").mockRejectedValue(
    new TypeError("No request is expected."),
  );
  const toast = spyOn(stellaToast, "add").mockReturnValue("toast");
  const resolve = mock(() => "a statute");
  const open = mock(() => undefined);

  await openPublicLawLink({ resolve, open });
  await openCaseLawDecision(
    { type: "ref", ref: "00000000-0000-4000-8000-000000000001" },
    open,
  );

  expect(resolve).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
  expect(toast.mock.calls).toEqual([
    [{ title: "Coming soon", type: "neutral" }],
    [{ title: "Coming soon", type: "neutral" }],
  ]);
});
