import { expect, test } from "bun:test";

import { lintRuleAcrossFiles, runSingleRule } from "./lint-single-rule.ts";

const cases = [
  {
    title: "reports broad route refresh",
    source:
      'import { useRouter } from "@tanstack/react-router";\nconst router = useRouter();\nrouter.invalidate();',
    lines: [3],
    sourcePath: "source.ts",
  },
  {
    title: "reports destructured alias refresh",
    source:
      'import { useRouter as currentRouter } from "@tanstack/react-router";\nconst { invalidate: refresh } = currentRouter();\nrefresh();',
    lines: [3],
    sourcePath: "source.ts",
  },
  {
    title: "allows the lifecycle owner",
    source:
      'import { useRouter } from "@tanstack/react-router";\nconst router = useRouter();\nrouter.invalidate();',
    lines: [],
    sourcePath: "apps/web/src/hooks/use-invalidate-session.ts",
  },
  {
    title: "allows the route error page's loader retry",
    source:
      'import { useRouter } from "@tanstack/react-router";\nconst router = useRouter();\nrouter.invalidate({ filter: (match) => match.status === "error" });',
    lines: [],
    sourcePath: "apps/web/src/components/route-components.tsx",
  },
  {
    title: "allows query cache refresh",
    source: 'queryClient.invalidateQueries({ queryKey: ["records"] });',
    lines: [],
    sourcePath: "source.ts",
  },
];

test.each(cases)(
  "no-raw-router-invalidation: $title",
  async ({ source, lines, sourcePath }) => {
    expect(
      (
        await runSingleRule("no-raw-router-invalidation", source, {
          sourcePath,
        })
      ).lines,
    ).toEqual(lines);
  },
);

test("router imports, receivers and destructured aliases stay in their own file", async () => {
  // Whichever file the worker visits first, its router names all refer to
  // ordinary query helpers in the other file.
  const source = (router: string, query: string) =>
    [
      `import { useRouter as use${router} } from "@tanstack/react-router";`,
      `import { use${query} } from "./records";`,
      `const current${router} = use${router}();`,
      `const { invalidate: refresh${router} } = use${router}();`,
      `current${router}.invalidate();`,
      `refresh${router}();`,
      `const local = use${query}();`,
      "local.invalidate();",
      `const current${query} = queryCache();`,
      `current${query}.invalidate();`,
      `const refresh${query} = (key) => client.invalidateQueries({ queryKey: key });`,
      `refresh${query}(["records"]);`,
    ].join("\n");
  expect(
    await lintRuleAcrossFiles("no-raw-router-invalidation", {
      "a.ts": source("First", "Second"),
      "b.ts": source("Second", "First"),
    }),
  ).toEqual({ "a.ts": [5, 6], "b.ts": [5, 6] });
});
