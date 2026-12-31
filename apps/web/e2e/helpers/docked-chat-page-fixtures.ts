import type { Page } from "@playwright/test";

import { E2E_API_ORIGIN } from "./api";
import {
  DOCKED_CHAT_CATALOGUE_PACK,
  DOCKED_CHAT_CATALOGUE_PACKS,
  DOCKED_CHAT_CATALOGUE_PREVIEW,
  DOCKED_CHAT_CATALOGUE_TEMPLATE,
  DOCKED_CHAT_LIBRARY_EDITION_ID,
  DOCKED_CHAT_LIBRARY_SECTION_ID,
  dockedChatPagePayloads,
} from "./docked-chat-page-payloads";
import { apiJson, respond } from "./route-mock";
import type { RouteReply } from "./route-mock";

const CATALOGUE_PATH = "/v1/public/knowledge/template-packs";

type DockedChatPageFixtureOptions = {
  workspaceId: string;
  /** The world fixture's uploaded document id; also names these HTTP-only records. */
  resourceId: string;
};

/** Rich route-content reads keep the real shell and dock mounted without domain writes. */
export const installDockedChatPageFixtures = async (
  page: Page,
  { workspaceId, resourceId }: DockedChatPageFixtureOptions,
) => {
  const {
    invoice,
    report,
    correspondence,
    registryLookup,
    libraryEdition,
    librarySection,
    librarySectionAnnotations,
    librarySectionCitations,
  } = dockedChatPagePayloads({ workspaceId, resourceId });
  const responses = new Map<string, RouteReply>([
    [
      `/v1/invoices/${workspaceId}/${resourceId}`,
      apiJson("v1/invoices/:workspaceId/:invoiceId", "get", invoice),
    ],
    [
      `/v1/workspaces/${workspaceId}/reports/${resourceId}`,
      apiJson("v1/workspaces/:workspaceId/reports/:exportId", "get", report),
    ],
    [
      `/v1/workspaces/${workspaceId}/correspondence/${resourceId}`,
      apiJson(
        "v1/workspaces/:workspaceId/correspondence/:correspondenceId",
        "get",
        correspondence,
      ),
    ],
    [
      `/v1/library/editions/${DOCKED_CHAT_LIBRARY_EDITION_ID}`,
      apiJson("v1/library/editions/:editionId", "get", libraryEdition),
    ],
    [
      `/v1/library/editions/${DOCKED_CHAT_LIBRARY_EDITION_ID}/sections/${DOCKED_CHAT_LIBRARY_SECTION_ID}`,
      apiJson(
        "v1/library/editions/:editionId/sections/:sectionId",
        "get",
        librarySection,
      ),
    ],
    [
      `/v1/library/editions/${DOCKED_CHAT_LIBRARY_EDITION_ID}/sections/${DOCKED_CHAT_LIBRARY_SECTION_ID}/annotations`,
      apiJson(
        "v1/library/editions/:editionId/sections/:sectionId/annotations",
        "get",
        librarySectionAnnotations,
      ),
    ],
    [
      `/v1/library/editions/${DOCKED_CHAT_LIBRARY_EDITION_ID}/sections/${DOCKED_CHAT_LIBRARY_SECTION_ID}/citations`,
      apiJson(
        "v1/library/editions/:editionId/sections/:sectionId/citations",
        "get",
        librarySectionCitations,
      ),
    ],
    [
      CATALOGUE_PATH,
      apiJson(
        "v1/public/knowledge/template-packs",
        "get",
        DOCKED_CHAT_CATALOGUE_PACKS,
      ),
    ],
    [
      `${CATALOGUE_PATH}/${DOCKED_CHAT_CATALOGUE_PACK.id}`,
      apiJson(
        "v1/public/knowledge/template-packs/:packId",
        "get",
        DOCKED_CHAT_CATALOGUE_PACK,
      ),
    ],
    [
      `${CATALOGUE_PATH}/${DOCKED_CHAT_CATALOGUE_PACK.id}/templates/${DOCKED_CHAT_CATALOGUE_TEMPLATE.id}/preview`,
      apiJson(
        "v1/public/knowledge/template-packs/:packId/templates/:templateId/preview",
        "get",
        DOCKED_CHAT_CATALOGUE_PREVIEW,
      ),
    ],
  ]);
  const apiOrigin = new URL(E2E_API_ORIGIN).origin;
  const isRegistryFixture = (url: URL) =>
    url.pathname === "/v1/contacts/business-registries" &&
    url.searchParams.get("registry") === "companies-house" &&
    url.searchParams.get("q") === "12345678";
  await page.route(
    (url) =>
      url.origin === apiOrigin &&
      (responses.has(url.pathname) || isRegistryFixture(url)),
    async (route) => {
      if (route.request().method() !== "GET") {
        await route.fallback();
        return;
      }
      const requestUrl = new URL(route.request().url());
      const pathname = requestUrl.pathname;
      // A successful no-match lookup renders the real registry page without
      // credentials, an external request, or a fabricated registry record.
      const response = isRegistryFixture(requestUrl)
        ? apiJson("v1/contacts/business-registries", "get", registryLookup)
        : responses.get(pathname);
      if (response === undefined) {
        throw new Error(`Missing docked-chat page fixture for ${pathname}`);
      }
      await respond(route, response);
    },
  );
};
