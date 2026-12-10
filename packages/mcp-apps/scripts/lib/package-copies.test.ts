import { expect, test } from "bun:test";

import { duplicatePackageCopies } from "./package-copies";

test("two installed versions of one package are reported with both copies", () => {
  expect(
    duplicatePackageCopies([
      "../../node_modules/.bun/temporal-polyfill@1.0.8/node_modules/temporal-polyfill/chunks/internal.js",
      "../../node_modules/.bun/temporal-polyfill@1.0.9/node_modules/temporal-polyfill/chunks/internal.js",
      "../../node_modules/.bun/temporal-polyfill@1.0.9/node_modules/temporal-polyfill/index.js",
    ]),
  ).toEqual(
    new Map([
      [
        "temporal-polyfill",
        [
          "../../node_modules/.bun/temporal-polyfill@1.0.8/node_modules/temporal-polyfill",
          "../../node_modules/.bun/temporal-polyfill@1.0.9/node_modules/temporal-polyfill",
        ],
      ],
    ]),
  );
});

test("files of one copy, workspace sources and scoped packages are not duplicates", () => {
  expect(
    duplicatePackageCopies([
      "../../node_modules/react/index.js",
      "../../node_modules/react/cjs/react.production.js",
      "../../node_modules/@base-ui/react/esm/button/Button.js",
      "../../node_modules/@base-ui/react-utils/esm/index.js",
      "src/case-law-results/app.tsx",
      "../ui/src/components/button.tsx",
    ]).size,
  ).toBe(0);
});

test("a nested copy under another package counts as a second copy", () => {
  expect([
    ...duplicatePackageCopies([
      "C:\\repo\\node_modules\\@scope\\pkg\\index.js",
      "C:\\repo\\node_modules\\other\\node_modules\\@scope\\pkg\\index.js",
    ]).keys(),
  ]).toEqual(["@scope/pkg"]);
});
