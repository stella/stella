import { decodeSourceRawEnvelope } from "@stll/case-law-ingestion-core/source-raw-envelope";
import { load } from "@stll/html";

import {
  RETENTION_PROJECTION_FAILURE,
  RETENTION_TEXT_ABSENCE,
  type RetentionPolicy,
  type RetentionProjection,
} from "@/api/handlers/case-law/ingestion/retention/retention-policy";
import { htmlParagraphs } from "@/api/handlers/case-law/ingestion/retention/sources/html-paragraphs";

function projectSupplement(raw: string): RetentionProjection {
  const parts = decodeSourceRawEnvelope(raw);
  if (!parts) {
    return {
      type: "unreadable",
      reason: RETENTION_PROJECTION_FAILURE.UNREADABLE_ENVELOPE,
    };
  }
  const detail = parts["detail"];
  if (detail === undefined) {
    return { type: "no-text", reason: RETENTION_TEXT_ABSENCE.NOT_PUBLISHED };
  }
  const $ = load(detail);
  const body = $("#textoxslt");
  if (body.length !== 1) {
    return {
      type: "unreadable",
      reason: RETENTION_PROJECTION_FAILURE.MISSING_TEXT_PART,
    };
  }
  return {
    type: "source",
    source: { type: "paragraphs", paragraphs: htmlParagraphs($.html(body)) },
  };
}

export const esTcBoeRetention: RetentionPolicy = {
  type: "checked",
  project: async (raw) => await Promise.resolve(projectSupplement(raw)),
};
