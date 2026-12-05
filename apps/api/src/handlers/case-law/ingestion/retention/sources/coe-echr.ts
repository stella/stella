import { decodeSourceRawEnvelope } from "@stll/case-law-ingestion-core/source-raw-envelope";

import {
  RETENTION_PROJECTION_FAILURE,
  RETENTION_TEXT_ABSENCE,
  type RetentionPolicy,
} from "../retention-policy";
import { docxParagraphs } from "./docx-paragraphs";

export const coeEchrRetention = {
  type: "checked",
  async project(sourceRaw, { sourceRawObjects }) {
    const parts = decodeSourceRawEnvelope(sourceRaw);
    if (parts === null) {
      return {
        type: "unreadable",
        reason: RETENTION_PROJECTION_FAILURE.UNREADABLE_ENVELOPE,
      };
    }
    const route = parts["text-route"];
    if (route === "publisher-placeholder" || route === "document-absent") {
      return { type: "no-text", reason: RETENTION_TEXT_ABSENCE.NOT_PUBLISHED };
    }
    if (route === "publisher-non-docx") {
      return {
        type: "no-text",
        reason: RETENTION_TEXT_ABSENCE.SEPARATE_DOCUMENT,
      };
    }
    const bytes = sourceRawObjects["document"]?.bytes;
    if (route !== "docx" || bytes === undefined) {
      return {
        type: "unreadable",
        reason: RETENTION_PROJECTION_FAILURE.MISSING_TEXT_PART,
      };
    }
    const paragraphs = await docxParagraphs(bytes, "word-visible");
    return paragraphs === null
      ? {
          type: "unreadable",
          reason: RETENTION_PROJECTION_FAILURE.UNREADABLE_DOCUMENT,
        }
      : { type: "source", source: { type: "paragraphs", paragraphs } };
  },
} satisfies RetentionPolicy;
