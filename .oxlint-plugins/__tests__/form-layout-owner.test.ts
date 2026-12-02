import { describe, expect, test } from "bun:test";

import { layoutTokens } from "../form-layout-owner.ts";
import { runSingleRule } from "./lint-single-rule.ts";

const RULE = "form-layout-owner";

const IMPORTS = [
  'import { Field } from "@stll/ui/field";',
  'import { Form } from "@stll/ui/form";',
  'import * as Forms from "@stll/ui/form";',
  'import { cn } from "@stll/ui/lib/utils";',
];

/** Reported lines, counted from the first line after the imports. */
const lint = async (lines: readonly string[]): Promise<number[]> =>
  (
    await runSingleRule(RULE, [...IMPORTS, ...lines].join("\n"), {
      sourcePath: "surface.tsx",
    })
  ).lines.map((line) => line - IMPORTS.length);

describe("form-layout-owner", () => {
  // Each case is a className a call site passed before the layout props
  // existed (onboarding, billing, settings, desktop and dialog forms).
  test.concurrent("reports layout set on Form and Field", async () => {
    expect(
      await lint([
        'export const a = <Form className="flex flex-col gap-4" />;',
        'export const b = <Form className="mt-7 flex min-h-0 flex-1 flex-col" />;',
        'export const c = <Form className="contents" />;',
        'export const d = <Form className="min-h-0 flex-1 gap-0" />;',
        'export const e = <Form className="flex flex-col gap-3 rounded-md border p-3" />;',
        'export const f = <Form className="grid sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)_auto]" />;',
        'export const g = <Form className="sm:flex-row sm:items-center" />;',
        'export const h = <Form className="space-y-2" />;',
        'export const i = <Field className="w-full gap-1.5" />;',
        'export const j = <Field className="min-h-11 flex-row items-center gap-2" />;',
        'export const k = <Forms.Form className="items-start gap-2" />;',
        'export const l = <Form className={cn("mt-3", on ? "flex-wrap" : "w-auto")} />;',
        'export const m = <Field className={cn({ "justify-center": on })} />;',
      ]),
    ).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
  });

  test.concurrent("reports a className or spread it cannot read", async () => {
    expect(
      await lint([
        "export const a = <Form className={rowClass} />;",
        'export const b = <Form className={cn("gap-0", position.className)} />;',
        `export const c = <Field className={\`w-full \${extra}\`} />;`,
        "export const d = <Field {...props} />;",
        'export const e = <Form className={classes("mt-1")} />;',
      ]),
    ).toEqual([1, 2, 3, 4, 5]);
  });

  test.concurrent(
    "follows bindings: aliases, the package root, and look-alike composers",
    async () => {
      const source = [
        'import { Form as Shell } from "@stll/ui";',
        'import { cn } from "@stll/ui/utils";',
        'import { cn as join } from "./local-classes";',
        "const Aliased = Shell;",
        'export const a = <Shell className="gap-6" />;',
        'export const b = <Aliased className="flex-wrap" />;',
        'export const c = <Shell className={join("mt-2")} />;',
        "export const d = (cn: (value: string) => string) =>",
        '  <Shell className={cn("mt-2")} />;',
        'export const e = <Shell className={cn("mt-2", "[&_input]:w-full")} />;',
        'export const f = <Shell className={cn("mt-2")} />;',
        'export const g = (Shell: () => null) => <Shell className="gap-6" />;',
        'import { cn as compose } from "@stll/ui/utils";',
        'import { Field as Piece } from "@stll/ui/components/field";',
        'export const h = <Shell className={compose("mt-2")} />;',
        // The alias resolves where it is declared, past a shadowing parameter.
        'export const i = (Shell: () => null) => <Aliased className="gap-6" />;',
        'export const k = <Piece className="gap-2" />;',
      ].join("\n");
      expect(
        (await runSingleRule(RULE, source, { sourcePath: "surface.tsx" }))
          .lines,
      ).toEqual([5, 6, 7, 9, 10, 16, 17]);
    },
  );

  test.concurrent(
    "leaves placement, layout props and other components alone",
    async () => {
      expect(
        await lint([
          'export const a = <Form className="mt-7 min-h-0 flex-1" layout="sections" />;',
          'export const b = <Form className="mx-auto max-w-2xl" layout="inline" />;',
          'export const c = <Form className="max-w-sm" />;',
          'export const d = <Field className="min-w-0 sm:col-span-2 sm:col-start-2" />;',
          'export const e = <Field className={cn(wide && "sm:col-span-2")} />;',
          'export const f = <Field className="w-auto min-w-36 flex-[2] self-end" />;',
          'export const g = <Form {...{ id: "invite" }} />;',
          'export const h = <Card className="flex flex-col gap-4" />;',
          'export const i = <form className="flex flex-col gap-4" />;',
          "export const j = <Form />;",
          'export const k = <Form className="col-2 row-[2/-1] mbs-2 inline-32 w-[length:var(--width)]" />;',
          'export const l = <Form className="sm:max-w-sm data-[open]:mt-2 in-[[data-pane]:hover]:mt-1" />;',
        ]),
      ).toEqual([]);
    },
  );

  test.concurrent("a Form from another module is not owned", async () => {
    const source = [
      'import { Form } from "./local-form";',
      'export const a = <Form className="flex flex-col gap-4" />;',
    ].join("\n");
    expect(
      (await runSingleRule(RULE, source, { sourcePath: "surface.tsx" })).lines,
    ).toEqual([]);
  });
});

describe("layoutTokens", () => {
  test("reads display utilities that share a sizing prefix", () => {
    expect(
      layoutTokens("inline-flex inline-block block-24 max-inline-80"),
    ).toEqual(["inline-flex", "inline-block"]);
  });

  test("a class that targets other elements is never placement", () => {
    expect(layoutTokens("[&_input]:w-full *:mt-2 [&>*]:flex-1")).toEqual([
      "[&_input]:w-full",
      "*:mt-2",
      "[&>*]:flex-1",
    ]);
  });

  test("keeps layout and look, drops placement under any variant", () => {
    expect(
      layoutTokens(
        "sm:mt-2 -mx-1 !w-full md:flex-1 flex flex-col flex-wrap gap-2 p-3 lg:grid-cols-2 items-center",
      ),
    ).toEqual([
      "flex",
      "flex-col",
      "flex-wrap",
      "gap-2",
      "p-3",
      "lg:grid-cols-2",
      "items-center",
    ]);
  });
});
