import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule";

test("stored readers cannot use strict parser checks through aliases or namespaces", async () => {
  expect(
    await lintSingleRule(
      "no-strict-stored-ast",
      [
        'import { hasUsableAst as usable } from "@stll/legal-ast";',
        'import * as ast from "@stll/legal-ast/document-ast";',
        "ast.isDocumentAst(row.payload);",
        "const { documentAstSchema } = ast;",
        'import { hasReadableAst } from "@stll/legal-ast/document-ast";',
      ].join("\n"),
    ),
  ).toEqual([1, 3, 4]);
});
