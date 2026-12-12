import { panic, Result } from "better-result";
import compileMessage from "icu-minify/compile";
import type { CompiledMessage } from "icu-minify/format";
import fs from "node:fs";
import path from "node:path";
import type { Plugin } from "vite";

const USE_INTL_FORMAT_MESSAGE = "use-intl/format-message";
const USE_INTL_FORMAT_ONLY = "use-intl/format-message/format-only";

const NAMESPACE_CATALOG_PATH =
  /\/apps\/web\/src\/i18n\/namespaces\/[^/]+\/[^/]+\.json$/u;
const FEATURE_CATALOG_PATH =
  /\/apps\/web\/src\/(?:(?!i18n\/langs\/).)+\/i18n\/langs\/[^/]+\.json$/u;
const FOLIO_CATALOG_PATH =
  /\/@stll\/folio-core\/dist\/i18n\/messages\/[^/]+\.gen\.js$/u;

const stripQuery = (id: string): string => {
  const queryIndex = id.indexOf("?");
  return queryIndex === -1 ? id : id.slice(0, queryIndex);
};

const toPosixPath = (filePath: string): string =>
  filePath.split(path.sep).join("/");

export const isWebMessageCatalogPath = (id: string): boolean => {
  const normalized = toPosixPath(stripQuery(id));
  return (
    NAMESPACE_CATALOG_PATH.test(normalized) ||
    FEATURE_CATALOG_PATH.test(normalized)
  );
};

export const isFolioMessageCatalogPath = (id: string): boolean =>
  FOLIO_CATALOG_PATH.test(toPosixPath(stripQuery(id)));

export const precompileWebMessage = (
  message: string,
  label: string,
): CompiledMessage => {
  const result = Result.try(() => compileMessage(message));
  if (!result.isOk()) {
    return panic(`Message ${label} is not valid ICU`, result.error);
  }
  return result.value;
};

/**
 * Recursively compiles every ICU message string in a catalog tree to the
 * precompiled AST form consumed by `use-intl/format-message/format-only`.
 */
export const precompileWebCatalogue = (
  catalogue: unknown,
  label = "",
): unknown => {
  if (typeof catalogue === "string") {
    return precompileWebMessage(catalogue, label);
  }
  if (
    typeof catalogue !== "object" ||
    catalogue === null ||
    Array.isArray(catalogue)
  ) {
    return panic(`Message ${label} is neither text nor a catalogue`);
  }
  return Object.fromEntries(
    Object.entries(catalogue).map(([key, value]) => [
      key,
      precompileWebCatalogue(value, label === "" ? key : `${label}.${key}`),
    ]),
  );
};

export const isClientEnvironment = (
  environment: { name: string } | undefined,
  ssr: boolean | undefined,
): boolean =>
  ssr !== true && (environment === undefined || environment.name === "client");

/**
 * Production build plugin that precompiles every web and Folio ICU message
 * catalog for the client bundle and swaps `use-intl/format-message` to
 * `use-intl/format-message/format-only`, evicting `@formatjs/icu-messageformat-parser`
 * and `@formatjs/icu-skeleton-parser` from browser chunks while keeping SSR
 * aligned with externalized `use-intl`.
 */
export const precompiledMessagesPlugin = (): Plugin => ({
  name: "stella-precompiled-messages",
  apply: "build",
  enforce: "pre",
  async resolveId(source, importer, options) {
    if (
      !isClientEnvironment(this.environment, options.ssr) ||
      source !== USE_INTL_FORMAT_MESSAGE
    ) {
      return null;
    }
    return await this.resolve(USE_INTL_FORMAT_ONLY, importer, {
      ...options,
      skipSelf: true,
    });
  },
  async load(id, options) {
    if (!isClientEnvironment(this.environment, options?.ssr)) {
      return null;
    }
    const cleanId = stripQuery(id);
    if (isWebMessageCatalogPath(cleanId)) {
      const raw: unknown = JSON.parse(fs.readFileSync(cleanId, "utf-8"));
      const compiled = precompileWebCatalogue(raw, cleanId);
      return JSON.stringify(compiled);
    }
    if (isFolioMessageCatalogPath(cleanId)) {
      const mod: unknown = await import(cleanId);
      if (typeof mod !== "object" || mod === null || !("default" in mod)) {
        return panic(`Folio catalog ${cleanId} has no default export`);
      }
      const compiled = precompileWebCatalogue(mod.default, cleanId);
      const serialized = JSON.stringify(compiled);
      return `export const messages = ${serialized};\nexport default messages;`;
    }
    return null;
  },
});
