import * as slimdom from "slimdom";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { sha256Hex } from "@stll/sha256/bun";

import {
  EDIT_SESSION_FILE_TYPE_CONFIG,
  type EditSessionFileType,
} from "@/api/lib/desktop-edit-file-types";
import { loadDocxArchive } from "@/api/lib/docx-archive";
import { declaredMimeMatchesMagic } from "@/api/lib/file-scan/magic";

const CONTENT_TYPES_NAMESPACE =
  "http://schemas.openxmlformats.org/package/2006/content-types";

export type ValidateDesktopEditFileBufferResult =
  { valid: true } | { valid: false; error: string };

export const validateDesktopEditFileBuffer = async ({
  buffer,
  fileType,
  checkpointHash,
}: {
  buffer: ArrayBuffer;
  checkpointHash?: string | null;
  fileType: EditSessionFileType;
}): Promise<ValidateDesktopEditFileBufferResult> => {
  if (fileType === "pdf") {
    if (
      checkpointHash !== undefined &&
      sha256Hex(new Uint8Array(buffer)) !== checkpointHash
    ) {
      return { valid: false, error: "The PDF checkpoint changed." };
    }
    return declaredMimeMatchesMagic(PDF_MIME_TYPE, new Uint8Array(buffer))
      ? { valid: true }
      : { valid: false, error: "Expected a PDF file" };
  }
  const config = EDIT_SESSION_FILE_TYPE_CONFIG[fileType];

  try {
    const archive = await loadDocxArchive(buffer);
    const contentTypesXml = await archive.readEntryString(
      "[Content_Types].xml",
    );
    if (contentTypesXml === null) {
      return { valid: false, error: "Missing [Content_Types].xml" };
    }

    let contentTypesDocument: slimdom.Document;
    try {
      contentTypesDocument = slimdom.parseXmlDocument(contentTypesXml);
    } catch (error) {
      return {
        valid: false,
        error: `Malformed [Content_Types].xml: ${error instanceof Error ? error.message : "unknown error"}`,
      };
    }

    const contentTypesRoot = contentTypesDocument.documentElement;
    if (
      contentTypesRoot?.localName !== "Types" ||
      contentTypesRoot.namespaceURI !== CONTENT_TYPES_NAMESPACE
    ) {
      return {
        valid: false,
        error: "Malformed [Content_Types].xml: unexpected root element",
      };
    }

    const mainPartXml = await archive.readEntryString(config.mainPartPath);
    if (mainPartXml === null) {
      return { valid: false, error: `Missing ${config.mainPartPath}` };
    }

    let document: slimdom.Document;
    try {
      document = slimdom.parseXmlDocument(mainPartXml);
    } catch (error) {
      return {
        valid: false,
        error: `Malformed ${config.mainPartPath}: ${error instanceof Error ? error.message : "unknown error"}`,
      };
    }

    const mainRoot = document.documentElement;
    if (
      !mainRoot ||
      mainRoot.localName !== config.mainRootLocalName ||
      !config.mainRootNamespaces.some(
        (namespace) => namespace === mainRoot.namespaceURI,
      )
    ) {
      return {
        valid: false,
        error: `Malformed ${config.mainPartPath}: unexpected root element`,
      };
    }

    const expectedPartName = `/${config.mainPartPath}`;
    const hasMainPartOverride = contentTypesRoot
      .getElementsByTagNameNS(CONTENT_TYPES_NAMESPACE, "Override")
      .some(
        (override) =>
          override.getAttribute("PartName") === expectedPartName &&
          override.getAttribute("ContentType") === config.mainPartContentType,
      );
    if (!hasMainPartOverride) {
      return {
        valid: false,
        error: `Malformed [Content_Types].xml: missing ${expectedPartName} override`,
      };
    }

    return { valid: true };
  } catch (error) {
    return {
      valid: false,
      error: `Invalid ${fileType.toUpperCase()}: ${error instanceof Error ? error.message : "unknown error"}`,
    };
  }
};
