export type StellaPrepositionLocale = "cs" | "sk";

const WEB_NAMESPACES = "apps/web/src/i18n/namespaces/";
const CATALOG_PATHS = [
  new Bun.Glob(`${WEB_NAMESPACES}*/*.json`),
  new Bun.Glob("apps/web/src/**/i18n/langs/*.json"),
  new Bun.Glob("apps/{desktop,mobile,outlook}/src/i18n/langs/*.json"),
  new Bun.Glob("apps/landing/src/i18n/messages/*.json"),
  new Bun.Glob("packages/transactional/i18n/langs/*.json"),
];

export const isStellaPrepositionLocale = (
  locale: string,
): locale is StellaPrepositionLocale => locale === "cs" || locale === "sk";

/** The locale of a source catalog the product name fixer may rewrite. */
export const sourceCatalogLocale = (file: string) => {
  const relative = file.replace(/^\.\//u, "");
  if (
    relative.startsWith("apps/web/src/i18n/langs/") ||
    relative.split("/").includes("__fixtures__") ||
    !CATALOG_PATHS.some((glob) => glob.match(relative))
  ) {
    return undefined;
  }
  return relative.startsWith(WEB_NAMESPACES)
    ? relative.slice(WEB_NAMESPACES.length).split("/").at(0)
    : relative.split("/").at(-1)?.slice(0, -".json".length);
};
