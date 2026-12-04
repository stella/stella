import type enCatalog from "@/i18n/langs/en.json";
import enCore from "@/i18n/namespaces/en/core.json";

/**
 * One locale's total catalog, typed by the merged English catalog the
 * generator builds from every domain (a type-only import: nothing loads).
 */
export type LocaleMessages = typeof enCatalog;

/**
 * The English `core` domain, the only catalog in the startup bundle. It
 * renders what can paint before the root has loaded a locale (the boot and
 * root error views). Every other domain loads through
 * `@/i18n/langs/loaders.gen`.
 */
// SAFETY: translators are typed over the total catalog so one translator type
// serves every caller. Before the root loads every domain (it does so before
// any route renders), a key outside `core` reaches the shared missing-message
// handler in `@/i18n/intl-errors` instead of resolving.
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the shell catalog is the core subset of the total type; see SAFETY above
export const shellMessages = enCore as LocaleMessages;
