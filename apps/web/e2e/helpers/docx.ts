import type { APIRequestContext } from "@playwright/test";
import { panic } from "better-result";

import { parseStreamingXml, type XmlElement } from "@stll/docx-core/xml";
import { ZipArchive } from "@stll/docx-core/zip";

import { readDownload } from "../core/evidence";
import { apiGet } from "./api";
import type { ApiOk } from "./route-mock";
import { PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS } from "./wait-budgets";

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

export const readDocumentHistory = async (
  request: APIRequestContext,
  entityPath: string,
) => {
  const history = await apiGet<
    ApiOk<"v1/entities/:workspaceId/entity/:entityId/versions", "get">
  >(request, `${entityPath}/versions`);
  if (history.olderCursor !== null) {
    return panic("Expected the complete document history on one page");
  }
  return history;
};

export const readDocumentVersionIds = async (
  request: APIRequestContext,
  entityPath: string,
) => {
  const history = await readDocumentHistory(request, entityPath);
  return history.versions.map(({ id }) => id);
};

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

/** The plain text fixtures contain paragraphs of runs, with no fields or drawings. */
export const plainDocumentText = (xml: string) => {
  const parsed = parseStreamingXml(xml);
  if (parsed.status !== "parsed") {
    return panic("Saved DOCX has invalid document XML");
  }
  const text = (node: XmlElement): string => {
    const children = node.elements ?? [];
    if (node.name === "w:t") {
      return children.map((child) => child.text).join("");
    }
    return children.map(text).join("");
  };
  return text(parsed.value);
};

export const readSavedTemplate = async (
  request: APIRequestContext,
  templateId: string,
) => {
  const saved = await apiGet<ApiOk<"v1/templates/:templateId", "get">>(
    request,
    `/templates/${templateId}`,
  );
  if (saved.id !== templateId) {
    return panic("Saved template has a different id");
  }
  const bytes = await readDownload(async () => {
    const response = await request.get(saved.download.downloadUrl, {
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS,
    });
    if (!response.ok()) {
      return panic(
        `Template download failed with status ${String(response.status())}`,
      );
    }
    return response;
  });
  return {
    bytes,
    fieldCount: saved.fieldCount,
    text: plainDocumentText(await readDocumentXml(bytes)),
  };
};
