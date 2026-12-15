import type { APIRequestContext } from "@playwright/test";
import { panic } from "better-result";

import { ZipArchive } from "@stll/docx-core/zip";

import { apiGet } from "./api";

type EntityFileField = {
  id: string;
  propertyId: string;
  content: { type: string; fileName?: string };
};

type EntityWithFields = { fields: EntityFileField[] };

export const readEntity = async (
  request: APIRequestContext,
  workspaceId: string,
  entityId: string,
) =>
  await apiGet<EntityWithFields>(
    request,
    `/entities/${workspaceId}/entity/${entityId}`,
  );

export const findFileFieldForProperty = (
  entity: EntityWithFields,
  propertyId: string,
) =>
  entity.fields.find(
    (field) => field.propertyId === propertyId && field.content.type === "file",
  );

export const readDocumentXml = async (docxBuffer: Buffer) => {
  const zip = await ZipArchive.read(docxBuffer);
  const documentXml = await zip.entry("word/document.xml")?.text();
  if (documentXml === undefined) {
    return panic("Saved DOCX is missing word/document.xml");
  }
  return documentXml;
};
