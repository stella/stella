import { expect, test } from "bun:test";
import path from "node:path";

import { migrateDecisions } from "./codemod-decision-bar.ts";

const imports = `import { Button } from "@stll/ui/button";
import { DialogClose, DialogFooter } from "@stll/ui/dialog";`;
const cancel =
  '<DialogClose render={<Button variant="ghost" />}>Cancel</DialogClose>';
const remove = '<Button variant="destructive" onClick={remove}>Delete</Button>';
const run = (source: string) =>
  migrateDecisions("apps/web/example.tsx", source).output;

test("explicit slots preserve the close wrapper and a destructive main action", () => {
  const result = run(`${imports}
const a = <DialogFooter>${cancel}${remove}</DialogFooter>;
const b = <DialogFooter>${remove}${cancel}</DialogFooter>;`);
  expect(result).toContain(
    'cancel={<DialogClose render={<Button variant="outline" />}',
  );
  expect(result).toContain(`main={${remove}}`);
  expect(result).toContain(`destructive={${remove}}`);
  expect(result.match(/import \{ DecisionBar \}/gu)).toHaveLength(1);
  expect(run(result)).toBe(result);
});

test("conditional, annotated, unrelated and nonstandard controls stay for review", () => {
  for (const pair of [
    `${cancel}{show && ${remove}}`,
    `${cancel}{/* keep */}${remove}`,
    `<Button {...props} />${remove}`,
    `<Button>Skip</Button>${remove}`,
  ]) {
    const source = `${imports}
const dialog = <DialogFooter>${pair}</DialogFooter>;`;
    expect(run(source)).toBe(source);
  }
  const menu = `${imports}
const menu = <Menu>${cancel}${remove}</Menu>;`;
  expect(run(menu)).toBe(menu);
});

test("the render prop and runtime import must be known", () => {
  const pair = `const d = <DialogFooter>${cancel}${remove}</DialogFooter>;`;
  for (const source of [
    imports + pair.replace(" />}>", " />} {...props}>"),
    ...["import type { DecisionBar }", "import { type DecisionBar }"].map(
      (declaration) =>
        `${imports}\n${declaration} from "@stll/ui/decision-bar";\n${pair}`,
    ),
  ]) {
    expect(run(source)).toBe(source);
  }
});

test("an absolute UI path uses the sibling import and counts each footer once", () => {
  const file = path.resolve(
    import.meta.dir,
    "../packages/ui/src/components/example.tsx",
  );
  const source = `${imports.replaceAll("@stll/ui/", "./")}
const a = <DialogFooter>${cancel}${remove}</DialogFooter>;
const b = <DialogFooter>${remove}${cancel}</DialogFooter>;`;
  const { output, changed } = migrateDecisions(file, source);
  expect(changed).toBe(2);
  expect(output).toContain('import { DecisionBar } from "./decision-bar";');
  expect(migrateDecisions(file, output)).toEqual({ output, changed: 0 });
});
