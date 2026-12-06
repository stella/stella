import type enCatalog from "@/i18n/langs/en.json";
import enCore from "@/i18n/namespaces/en/core.json";

/**
 * One locale's total catalog, typed by the merged English catalog the
 * generator builds from every domain (a type-only import: nothing loads).
 */
export type LocaleMessages = typeof enCatalog;

/**
 * The `core` domain: the strings that render before a locale's catalog is
 * ready (the boot, root error and not-found views, transport errors). A
 * locale's total catalog holds it, so it is assignable here.
 */
export type CoreMessages = typeof enCore;

/**
 * The English `core` domain, the only catalog in the startup bundle. Every
 * other domain loads through `@/i18n/langs/loaders.gen`.
 */
export const shellMessages = enCore;
