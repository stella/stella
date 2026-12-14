import { expect, test } from "bun:test";

import { UI_LOCALES } from "@stll/locales";

import { CI_GENERATED_OUTPUTS } from "./generated-files";

// The inventory stays free of imports (CI reads it from a sparse checkout with
// no install), so it lists the web catalogs by hand; this binds the list to
// the locale registry.
test("web messages list one generated catalog per UI locale", () => {
  const catalogLocales = CI_GENERATED_OUTPUTS.webMessages.flatMap(
    (file) =>
      /^apps\/web\/src\/i18n\/langs\/(.+)\.json$/u.exec(file)?.at(1) ?? [],
  );
  expect(catalogLocales.toSorted()).toEqual(UI_LOCALES.toSorted());
});
