import { expect, test } from "bun:test";

import { lintRuleAcrossFiles } from "./lint-single-rule.ts";

test("the frame exception covers only the page owner and quiet auth pickers and aliases keep their import identity", async () => {
  const part =
    'import {lazy as load} from "react";\nconst LazyProtectedAppFrame = load(loader);\n';
  const frame = "apps/web/src/routes/-app-frame-host.tsx";
  const owner = "apps/web/src/components/lazy-part.tsx";
  const sidebar = "apps/web/src/components/sidebar.tsx";
  const calls = await lintRuleAcrossFiles("require-lazy-part", {
    [frame]: `${part}const Pickers = load(loader);\nconst AuthFramePickers = load(loader);`,
    [owner]: part,
    [sidebar]: part,
    "timer.ts": 'import React from "react";\nReact.lazy(loader);',
    "dialog.ts": 'import * as R from "react";\nR["lazy"](loader);',
    "dev.ts":
      'import {lazy as load} from "react";\nconst flag = import.meta.env.DEV;\nconst A = flag ? load(loader) : null;\nconst B = import.meta.env.DEV ? null : load(loader);',
    "other.ts": 'import { lazy } from "other";\nlazy(loader);',
  });
  expect(calls).toEqual({
    [frame]: [3],
    [owner]: [],
    [sidebar]: [2],
    "timer.ts": [2],
    "dialog.ts": [2],
    "dev.ts": [4],
    "other.ts": [],
  });
});
