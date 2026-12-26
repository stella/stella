import { defineFeatureCatalog } from "@/i18n/feature-catalog";

const messages = async <T>(load: Promise<{ default: T }>) =>
  (await load).default;
export const matterImportCatalog = defineFeatureCatalog({
  en: async () => await messages(import("./i18n/langs/en.json")),
  ar: async () => await messages(import("./i18n/langs/ar.json")),
  cs: async () => await messages(import("./i18n/langs/cs.json")),
  de: async () => await messages(import("./i18n/langs/de.json")),
  es: async () => await messages(import("./i18n/langs/es.json")),
  et: async () => await messages(import("./i18n/langs/et.json")),
  fr: async () => await messages(import("./i18n/langs/fr.json")),
  hu: async () => await messages(import("./i18n/langs/hu.json")),
  it: async () => await messages(import("./i18n/langs/it.json")),
  lt: async () => await messages(import("./i18n/langs/lt.json")),
  lv: async () => await messages(import("./i18n/langs/lv.json")),
  pl: async () => await messages(import("./i18n/langs/pl.json")),
  "pt-BR": async () => await messages(import("./i18n/langs/pt-BR.json")),
  sk: async () => await messages(import("./i18n/langs/sk.json")),
});
