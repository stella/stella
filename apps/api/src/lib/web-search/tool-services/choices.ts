import {
  READING_SERVICES,
  SEARCH_SERVICES,
  TRANSLATION_SERVICES,
} from "@/api/lib/web-search/tool-services/ids";

export type WebChoices = {
  searchService: (typeof SEARCH_SERVICES)[number] | null;
  readService: (typeof READING_SERVICES)[number] | null;
};

export type ToolDeployment = {
  featureEnabled: boolean;
  searchProvider: "tavily" | undefined;
  fetchProvider: "jina" | undefined;
  exaEnabled?: boolean;
};

export const availableServices = (deploy: ToolDeployment) => ({
  translate: TRANSLATION_SERVICES,
  search: SEARCH_SERVICES.filter(
    (id) =>
      deploy.featureEnabled &&
      (id === "exa" ? deploy.exaEnabled : deploy.searchProvider === id),
  ),
  read: READING_SERVICES.filter(
    (id) =>
      deploy.featureEnabled &&
      (id === "exa"
        ? deploy.exaEnabled
        : id === (deploy.fetchProvider ?? "native")),
  ),
});

// An explicit choice that becomes unavailable must never send a job elsewhere.
export const selectedWebServices = (
  deploy: ToolDeployment,
  choices?: WebChoices,
) => {
  const available = availableServices(deploy);
  const search = choices?.searchService ?? deploy.searchProvider;
  const read = choices?.readService ?? deploy.fetchProvider ?? "native";
  return {
    search: search && available.search.includes(search) ? search : null,
    read: available.read.includes(read) ? read : null,
  };
};
