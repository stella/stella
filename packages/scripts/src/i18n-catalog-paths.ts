export type StellaPrepositionLocale = "cs" | "sk";

const WEB_NAMESPACES = "apps/web/src/i18n/namespaces/";
const STELLA_CATALOG_PATHS = [
  new Bun.Glob(`${WEB_NAMESPACES}{cs,sk}/*.json`),
  new Bun.Glob("apps/web/src/**/i18n/langs/{cs,sk}.json"),
  new Bun.Glob("apps/{desktop,mobile}/src/i18n/langs/{cs,sk}.json"),
  new Bun.Glob("apps/landing/src/i18n/messages/{cs,sk}.json"),
  new Bun.Glob("packages/transactional/i18n/langs/{cs,sk}.json"),
];

export const isStellaPrepositionLocale = (
  locale: string,
): locale is StellaPrepositionLocale => locale === "cs" || locale === "sk";

/** Source catalogs eligible for the Czech and Slovak preposition fixer. */
export const stellaPrepositionCatalogLocale = (file: string) => {
  const relative = file.replace(/^\.\//u, "");
  if (
    relative.startsWith("apps/web/src/i18n/langs/") ||
    relative.split("/").includes("__fixtures__") ||
    !STELLA_CATALOG_PATHS.some((glob) => glob.match(relative))
  ) {
    return undefined;
  }
  const locale = relative.startsWith(WEB_NAMESPACES)
    ? relative.slice(WEB_NAMESPACES.length).split("/").at(0)
    : relative.split("/").at(-1)?.slice(0, -".json".length);
  return locale !== undefined && isStellaPrepositionLocale(locale)
    ? locale
    : undefined;
};
