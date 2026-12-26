import { defineFeatureCatalog } from "@/i18n/feature-catalog";

const messages = async <T>(load: Promise<{ default: T }>) =>
  (await load).default;
export const matterImportCatalog = defineFeatureCatalog({
  en: () => messages(import("./i18n/langs/en.json")),
  ar: () => messages(import("./i18n/langs/ar.json")),
  cs: () => messages(import("./i18n/langs/cs.json")),
  de: () => messages(import("./i18n/langs/de.json")),
  es: () => messages(import("./i18n/langs/es.json")),
  et: () => messages(import("./i18n/langs/et.json")),
  fr: () => messages(import("./i18n/langs/fr.json")),
  hu: () => messages(import("./i18n/langs/hu.json")),
  it: () => messages(import("./i18n/langs/it.json")),
  lt: () => messages(import("./i18n/langs/lt.json")),
  lv: () => messages(import("./i18n/langs/lv.json")),
  pl: () => messages(import("./i18n/langs/pl.json")),
  "pt-BR": () => messages(import("./i18n/langs/pt-BR.json")),
  sk: () => messages(import("./i18n/langs/sk.json")),
});
