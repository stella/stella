import type { APIRequestContext } from "@playwright/test";
import { panic } from "better-result";

import { apiDownloadFileField, apiGet } from "./api";
import { findFileFieldForProperty, readEntity } from "./docx";
import type { ApiOk } from "./route-mock";
import type { TestWorkspace } from "./workspace";

/** The messages filed in a matter, newest first. */
export const readFiledMail = async (
  request: APIRequestContext,
  workspaceId: string,
) => {
  const { items } = await apiGet<
    ApiOk<"v1/workspaces/:workspaceId/correspondence", "get">
  >(request, `/workspaces/${workspaceId}/correspondence`);
  return items;
};

export const readFiledMessage = async (
  request: APIRequestContext,
  workspaceId: string,
  correspondenceId: string,
) =>
  await apiGet<
    ApiOk<"v1/workspaces/:workspaceId/correspondence/:correspondenceId", "get">
  >(request, `/workspaces/${workspaceId}/correspondence/${correspondenceId}`);

/** The bytes stored for a document of the matter. */
export const readStoredFile = async (
  request: APIRequestContext,
  { id, filePropertyId }: Pick<TestWorkspace, "id" | "filePropertyId">,
  entityId: string,
) => {
  const field =
    findFileFieldForProperty(
      await readEntity(request, id, entityId),
      filePropertyId,
    ) ?? panic("The document has no stored file");
  return await apiDownloadFileField(request, id, field.id);
};
