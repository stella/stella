import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { repoRelativePath } from "@stll/portable-path";

import { lintSingleRule } from "./lint-single-rule.ts";

const lint = async (
  lines: readonly string[],
  sourcePath = "apps/api/src/lib/files/derive.ts",
) =>
  await lintSingleRule("no-direct-pdf-save", [...lines, ""].join("\n"), {
    sourcePath,
  });

describe.serial("no-direct-pdf-save", () => {
  test("keeps raw editors and signing reservations within their owners", async () => {
    const source = [
      'import {DocumentEditor as Editor, SignatureField} from "@stll/pdf-engine/editor";',
      'import {openPdfEditor, openSigningEditor as open} from "@/api/lib/files/darkline-page-editor";',
      'import type {DocumentEditor} from "@stll/pdf-engine/editor";',
      'import * as engine from "@stll/pdf-engine/editor";',
      'const editors=await import("@stll/pdf-engine/editor");',
    ];
    expect(await lint(source)).toEqual([1, 1, 2, 4, 5]);
    expect(
      await lint(source, "apps/api/src/lib/files/pdf-signing/sign-pdf.ts"),
    ).toEqual([1, 4, 5]);
    expect(
      await lint(source, "apps/api/src/lib/files/darkline-page-editor.ts"),
    ).toEqual([]);
    expect(await lint(source, "apps/api/src/lib/files/derive.test.ts")).toEqual(
      [],
    );
    expect(await lint(['import { PDF } from "@libpdf/core";'])).toEqual([1]);
  });

  test.each([
    "apps/web/src/components/preview.dom.test.tsx",
    "apps/api/src/lib/files/derive.test.ts",
    "packages/example/src/fixture.ts",
  ])("excludes other PDF writers from %s", async (file) => {
    expect(
      await lint(
        [
          'import { PDF } from "@libpdf/core";',
          'const lib = await import("@libpdf/core");',
          'const editor = await import("@stll/pdf-engine/editor");',
        ],
        file,
      ),
    ).toEqual([1, 2]);
  });

  test("reports other PDF writers and rewriting command lines", async () => {
    expect(
      await lint([
        'import { PDFDocument } from "pdf-lib";',
        "declare const $: (parts: TemplateStringsArray) => unknown;",
        "export const c = async () => {",
        '  const kit = await import("pdfkit");',
        '  Bun.spawn(["qpdf", "--linearize", "in.pdf", "out.pdf"]);',
        "  $`gs -sDEVICE=pdfwrite -o out.pdf in.pdf`;",
        "  return [PDFDocument, kit];",
        "};",
      ]),
    ).toEqual([1, 4, 5, 6]);
  });

  test("reports nothing on the API's own PDF code", async () => {
    const root = path.resolve(import.meta.dir, "../..");
    const apiSource = path.join(root, "apps/api/src");
    const modules = readdirSync(apiSource, { recursive: true })
      .map(String)
      .filter(
        (file) =>
          file.endsWith(".ts") &&
          !file.endsWith(".test.ts") &&
          !file.startsWith("tests/"),
      )
      .map((file) => path.join(apiSource, file))
      .filter((file) =>
        /darkline-page-editor|@stll\/pdf-engine\/editor/u.test(
          readFileSync(file, "utf-8"),
        ),
      );
    expect(modules.length).toBeGreaterThan(0);

    const results = await Promise.all(
      modules.map(async (file) => {
        const relative = repoRelativePath(root, file);
        const lines = await lintSingleRule(
          "no-direct-pdf-save",
          readFileSync(file, "utf-8"),
          { sourcePath: relative },
        );
        return { label: relative, result: lines };
      }),
    );
    expect(results).toEqual(
      modules.map((file) => ({
        label: repoRelativePath(root, file),
        result: [],
      })),
    );
  });
});
