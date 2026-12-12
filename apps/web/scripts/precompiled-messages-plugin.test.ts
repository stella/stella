import { describe, expect, test } from "bun:test";
import type { RichTranslationValues } from "use-intl";
import { _createCache, _createIntlFormatters } from "use-intl/core";
import formatMessage from "use-intl/format-message";
import formatOnly from "use-intl/format-message/format-only";

import {
  isClientEnvironment,
  isFolioMessageCatalogPath,
  isWebMessageCatalogPath,
  precompileWebCatalogue,
  precompileWebMessage,
} from "./precompiled-messages-plugin";

describe("precompiled-messages-plugin", () => {
  test("matches web namespace, feature, and Folio message catalogs without matching merged langs files", () => {
    expect(
      isWebMessageCatalogPath(
        "/repo/apps/web/src/i18n/namespaces/en/core.json",
      ),
    ).toBe(true);
    expect(
      isWebMessageCatalogPath(
        "/repo/apps/web/src/features/docx/i18n/langs/cs.json",
      ),
    ).toBe(true);
    expect(
      isWebMessageCatalogPath("/repo/apps/web/src/i18n/langs/en.json"),
    ).toBe(false);
    expect(
      isWebMessageCatalogPath("/repo/apps/web/src/i18n/glossary.json"),
    ).toBe(false);
    expect(
      isFolioMessageCatalogPath(
        "/repo/node_modules/@stll/folio-core/dist/i18n/messages/en.gen.js",
      ),
    ).toBe(true);
  });

  test("compiled messages format identically to source ICU messages across plurals, placeholders, and escaped braces", () => {
    const source = {
      plain: "Save changes",
      placeholder: "Hello {name}",
      plural: "{count, plural, one {# matter} other {# matters}}",
      escaped: "Tokens: '{'date'}', '{'matterNumber'}'",
    };
    expect(precompileWebCatalogue({ nested: source }, "test")).toEqual({
      nested: {
        plain: precompileWebMessage(source.plain, "plain"),
        placeholder: precompileWebMessage(source.placeholder, "placeholder"),
        plural: precompileWebMessage(source.plural, "plural"),
        escaped: precompileWebMessage(source.escaped, "escaped"),
      },
    });

    const cache = _createCache();
    const formatters = _createIntlFormatters(cache);
    const options = {
      cache,
      formatters,
      locale: "en",
      timeZone: "UTC",
    };
    const cases: readonly [keyof typeof source, RichTranslationValues?][] = [
      ["plain"],
      ["placeholder", { name: "Ada" }],
      ["plural", { count: 1 }],
      ["plural", { count: 5 }],
      ["escaped"],
    ];

    for (const [key, values] of cases) {
      const expected = formatMessage(key, source[key], values, options);
      const actual = formatOnly(
        key,
        precompileWebMessage(source[key], key),
        values,
        options,
      );
      expect(actual).toBe(expected);
    }
  });

  test("skips SSR builds so externalized use-intl receives raw string catalogs", () => {
    expect(isClientEnvironment({ name: "client" }, false)).toBe(true);
    expect(isClientEnvironment({ name: "client" }, undefined)).toBe(true);
    expect(isClientEnvironment({ name: "ssr" }, undefined)).toBe(false);
    expect(isClientEnvironment({ name: "client" }, true)).toBe(false);
    expect(isClientEnvironment(undefined, true)).toBe(false);
  });
});
