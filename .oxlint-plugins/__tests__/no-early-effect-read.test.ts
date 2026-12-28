import { describe, expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

const lint = async (source: string) =>
  await lintSingleRule("no-early-effect-read", source, {
    sourcePath: "source.dom.test.tsx",
  });

const page = (effect: string, body: string) =>
  `const seen = [];\nconst Page = () => {\n${effect}\nreturn seen.length;\n};\n${body}`;

describe("no-early-effect-read", () => {
  test("reports each read outside a wait, once", async () => {
    expect(
      await lint(
        page(
          "React.useEffect(() => { seen.push(1); seen.push(2); return () => { seen.push(3); }; });",
          "await screen.findByText('a');\nuse(seen.at(-1));\nconst last = () => seen.at(-1);",
        ),
      ),
    ).toEqual([7, 8]);
  });
  test.each([
    [
      "a wait",
      "useEffect(() => { seen.push(1); });",
      "await testing.waitFor(() => expect(seen).toEqual([1]));",
    ],
    [
      "a layout effect",
      "useLayoutEffect(() => { seen.push(1); });",
      "use(seen);",
    ],
    [
      "an effect that only reads",
      "useEffect(() => { log(seen); });",
      "use(seen);",
    ],
    [
      "a variable of the component",
      "const own = []; useEffect(() => { own.push(1); });",
      "use(seen);",
    ],
  ])("accepts %s", async (_name, effect, body) => {
    expect(await lint(page(effect, body))).toEqual([]);
  });
});
