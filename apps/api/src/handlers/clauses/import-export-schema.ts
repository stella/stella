import * as v from "valibot";

import { displayNameSchema } from "@stll/api-contract/display-name";

import { isClauseBody } from "@/api/lib/clauses/types";
import type { ClauseBody } from "@/api/lib/clauses/types";
import { LIMITS } from "@/api/lib/limits";
import { isRecord } from "@/api/lib/type-guards";

import type { ClauseMetadata } from "./metadata";

export type ClauseExportVariant = {
  label: string;
  body: ClauseBody;
};

export type ClauseExportItem = {
  title: string;
  description: string | null;
  usageNotes: string | null;
  language: string | null;
  body: ClauseBody;
  // Author-curated alternative bodies. Optional so exports predating
  // variant support still import. Version history is intentionally not
  // exported: it is instance-local and the current body imports as v1.
  variants?: ClauseExportVariant[];
  metadata: ClauseMetadata | Record<string, unknown> | null;
  categoryName?: string | null;
  categoryPath?: string[] | null;
};

export type ClauseExportPayload = {
  version: 1;
  exportedAt: string;
  clauses: ClauseExportItem[];
};

// The clause `title` and variant `label` columns are varchar(256). Reject an
// over-long value here so a malformed import is a 400 validation error rather
// than a DB insert that fails mid-transaction and rolls the whole import back
// as a 500.
const MAX_TEXT_LENGTH = 256;

const isClauseExportVariantShape = (value: unknown): boolean => {
  if (!isRecord(value)) {
    return false;
  }
  if (
    typeof value["label"] !== "string" ||
    !value["label"] ||
    value["label"].length > MAX_TEXT_LENGTH
  ) {
    return false;
  }
  return isClauseBody(value["body"]);
};

const categoryNameSchema = displayNameSchema();
const isCategoryName = (name: unknown): name is string => {
  const parsed = v.safeParse(categoryNameSchema, name);
  return parsed.success && parsed.output === name;
};

const isClauseExportItemShape = (value: unknown): boolean => {
  if (!isRecord(value)) {
    return false;
  }
  if (
    typeof value["title"] !== "string" ||
    !value["title"] ||
    value["title"].length > MAX_TEXT_LENGTH
  ) {
    return false;
  }
  if (!isClauseBody(value["body"])) {
    return false;
  }
  if (
    value["metadata"] !== undefined &&
    value["metadata"] !== null &&
    !isRecord(value["metadata"])
  ) {
    return false;
  }
  const name = value["categoryName"];
  const path = value["categoryPath"];
  if (name !== undefined && name !== null && !isCategoryName(name)) {
    return false;
  }
  if (
    path !== undefined &&
    path !== null &&
    (!Array.isArray(path) ||
      path.length === 0 ||
      path.length > LIMITS.clauseCategoriesCount ||
      !path.every(isCategoryName) ||
      (name !== undefined && name !== null && path.at(-1) !== name))
  ) {
    return false;
  }
  const variants = value["variants"];
  if (variants !== undefined) {
    if (!Array.isArray(variants)) {
      return false;
    }
    return variants.every(isClauseExportVariantShape);
  }
  return true;
};

export const isClauseExportPayload = (
  value: unknown,
): value is ClauseExportPayload => {
  if (!isRecord(value)) {
    return false;
  }
  if (value["version"] !== 1) {
    return false;
  }
  if (typeof value["exportedAt"] !== "string") {
    return false;
  }
  if (!Array.isArray(value["clauses"])) {
    return false;
  }
  return value["clauses"].every(isClauseExportItemShape);
};
