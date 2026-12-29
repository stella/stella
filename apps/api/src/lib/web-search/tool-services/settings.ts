import * as v from "valibot";

import type { SafeId } from "@/api/lib/branded-types";
import { hasReadableTranslationKey } from "@/api/lib/document-translation/deepl-credential";
import { resolveWebSearchProvidersFromOrgSettingsRow } from "@/api/lib/web-search/load-org-keys";
import type { loadToolServiceRow } from "@/api/lib/web-search/load-org-keys";
import type { WebSearchDeployConfig } from "@/api/lib/web-search/select-provider";
import {
  EXA_REGIONS,
  READING_SERVICES,
  SEARCH_SERVICES,
  TRANSLATION_SERVICES,
} from "@/api/lib/web-search/tool-services/ids";

import { availableServices, selectedWebServices } from "./choices";

const serviceSchema = v.picklist([
  ...TRANSLATION_SERVICES,
  ...SEARCH_SERVICES,
  ...READING_SERVICES,
]);
const optionSchema = v.strictObject({
  id: serviceSchema,
  credential: v.picklist(["apiKey", "none"]),
  hasFirmKey: v.boolean(),
  sharedAvailable: v.boolean(),
  keylessAvailable: v.boolean(),
  region: v.nullable(v.picklist(EXA_REGIONS)),
  actions: v.array(v.picklist(["select", "saveKey", "removeKey"])),
});
const jobSchema = v.strictObject({
  available: v.boolean(),
  selected: v.nullable(serviceSchema),
  options: v.array(optionSchema),
});
export const toolServiceSettingsSchema = v.strictObject({
  translate: jobSchema,
  search: jobSchema,
  read: jobSchema,
});
type Option = v.InferOutput<typeof optionSchema>;
type Service = Option["id"];

export const toolServiceSettings = async (
  deploy: WebSearchDeployConfig,
  saved: Awaited<ReturnType<typeof loadToolServiceRow>>,
  organizationId: SafeId<"organization">,
) => {
  const providers = await resolveWebSearchProvidersFromOrgSettingsRow(
    organizationId,
    saved,
    deploy,
  );
  const hasKey = {
    native: false,
    exa: Boolean(saved?.exaSupplier),
    deepl: Boolean(saved?.deeplApiKeyEncrypted && saved.deeplApiKeyIv),
    tavily: Boolean(saved?.webSearchApiKeyEncrypted && saved.webSearchApiKeyIv),
    jina: Boolean(saved?.urlFetchApiKeyEncrypted && saved.urlFetchApiKeyIv),
  };
  const available = availableServices(deploy);
  const selected = selectedWebServices(deploy, saved);
  const option = (id: Service): Option => ({
    id,
    credential: id === "native" ? "none" : "apiKey",
    hasFirmKey: hasKey[id],
    sharedAvailable:
      (id === "tavily" && Boolean(deploy.platformSearchApiKey)) ||
      (id === "jina" && Boolean(deploy.platformFetchApiKey)),
    keylessAvailable: id === "native" || id === "jina",
    region: id === "exa" ? (saved?.exaRegion ?? null) : null,
    actions: [],
  });
  const visible = (id: Service) =>
    id !== "exa" || selected.search === "exa" || selected.read === "exa";
  const searchAvailable = providers.webSearchProvider !== null;
  return {
    translate: {
      available: await hasReadableTranslationKey(organizationId, saved),
      selected: saved?.translateService ?? ("deepl" as const),
      options: available.translate.map(option),
    },
    search: {
      available: searchAvailable,
      selected: selected.search,
      options: available.search.filter(visible).map(option),
    },
    read: {
      available: searchAvailable && providers.urlFetcher !== null,
      selected: selected.read,
      options: available.read.filter(visible).map(option),
    },
  };
};
