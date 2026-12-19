import { Result } from "better-result";
import { parseXmlDocument } from "slimdom";

import { decodeSourceRawEnvelope } from "@stll/case-law-ingestion-core/source-raw-envelope";

import {
  RETENTION_PROJECTION_FAILURE,
  RETENTION_TEXT_ABSENCE,
  type RetentionPolicy,
  type RetentionProjection,
} from "@/api/handlers/case-law/ingestion/retention/retention-policy";
import { isRecord } from "@/api/lib/type-guards";

// Read every text node in the original decision body independently of the
// section mapping. Massime have a different publication identity.
const project = (raw: string): RetentionProjection => {
  const document = decodeSourceRawEnvelope(raw)?.["document"];
  if (document === undefined) {
    return {
      type: "unreadable",
      reason: RETENTION_PROJECTION_FAILURE.MISSING_TEXT_PART,
    };
  }
  const parsed = Result.try((): unknown => JSON.parse(document));
  if (
    parsed.isErr() ||
    !isRecord(parsed.value) ||
    typeof parsed.value["decisionXml"] !== "string"
  ) {
    return {
      type: "unreadable",
      reason: RETENTION_PROJECTION_FAILURE.UNREADABLE_ENVELOPE,
    };
  }
  const xml = parsed.value["decisionXml"];
  const unreadable = {
    type: "unreadable",
    reason: RETENTION_PROJECTION_FAILURE.UNREADABLE_DOCUMENT,
  } as const;
  if (/<!DOCTYPE/iu.test(xml)) {
    return unreadable;
  }
  const result = Result.try(() => parseXmlDocument(xml));
  if (result.isErr()) {
    return unreadable;
  }
  const bodies = result.value.getElementsByTagNameNS(null, "pronuncia_testo");
  const body = bodies.at(0);
  if (!body || bodies.length !== 1) {
    return unreadable;
  }
  // Read the complete body independently, including direct text before
  // and after the named sections. Preserve nested paragraph boundaries.
  for (const element of body.getElementsByTagNameNS("*", "*")) {
    if (
      /^(?:p|paragrafo|paragraph|br|li|titolo|collegio|epigrafe|testo|fatto|diritto|dispositivo|dissenso|opinione)$/u.test(
        element.localName,
      )
    ) {
      element.prepend("\n");
      element.append("\n");
    }
  }
  const paragraphs = (body.textContent ?? "")
    .split(/\r?\n/u)
    .filter((line) => line.trim().length > 0);
  return paragraphs.length === 0
    ? { type: "no-text", reason: RETENTION_TEXT_ABSENCE.NOT_PUBLISHED }
    : { type: "source", source: { type: "paragraphs", paragraphs } };
};

export const itConstitutionalRetention: RetentionPolicy = {
  type: "checked",
  project: async (raw) => await Promise.resolve(project(raw)),
};
