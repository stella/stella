import * as v from "valibot";

import {
  BUNDLE_FONTS,
  BUNDLE_LIMITS,
  BUNDLE_POSITIONS,
} from "@stll/api-contract/pdf-bundle";

const integer = (min: number, max: number) =>
  v.pipe(v.number(), v.integer(), v.minValue(min), v.maxValue(max));
const decimal = (min: number, max: number) =>
  v.pipe(v.number(), v.finite(), v.minValue(min), v.maxValue(max));
const text = (max: number) =>
  v.pipe(
    v.string(),
    v.maxLength(max),
    v.check((s) => !/[\p{Cc}]/u.test(s)),
  );
const title = v.pipe(
  text(BUNDLE_LIMITS.title),
  v.check((s) => s.trim().length > 0),
);
const placement = {
  font: v.picklist(BUNDLE_FONTS),
  size: decimal(BUNDLE_LIMITS.minSize, BUNDLE_LIMITS.maxSize),
  position: v.picklist(BUNDLE_POSITIONS),
  margin: decimal(BUNDLE_LIMITS.minMargin, BUNDLE_LIMITS.maxMargin),
  start: integer(0, BUNDLE_LIMITS.start),
};
const bates = v.object({
  type: v.literal("bates"),
  ...placement,
  prefix: text(BUNDLE_LIMITS.prefix),
  digits: integer(1, BUNDLE_LIMITS.digits),
});
const numbering = v.variant("type", [
  bates,
  v.object({ type: v.literal("pages"), ...placement }),
]);
const source = v.object({
  file: v.blob(),
  title,
  label: text(BUNDLE_LIMITS.title),
  group: text(BUNDLE_LIMITS.title),
});
const request = v.variant("type", [
  v.object({ type: v.literal("bates"), source: v.blob(), numbering: bates }),
  v.object({
    type: v.literal("bundle"),
    sources: v.pipe(
      v.array(source),
      v.minLength(BUNDLE_LIMITS.minFiles),
      v.maxLength(BUNDLE_LIMITS.files),
    ),
    title,
    subtitle: text(BUNDLE_LIMITS.subtitle),
    indexTitle: title,
    cover: v.boolean(),
    index: v.boolean(),
    bookmarks: v.boolean(),
    numbering,
  }),
]);

export type BundleSource = v.InferOutput<typeof source>;
export type BundleNumbering = v.InferOutput<typeof numbering>;
export type BatesNumbering = v.InferOutput<typeof bates>;
export type PdfBundleRequest = v.InferOutput<typeof request>;

const errors = v.picklist([
  "invalid",
  "protected",
  "limit",
  "unsupported",
  "cancelled",
  "timeout",
  "failed",
]);
export type BundleFailure = v.InferOutput<typeof errors>;
export type PdfBundleReply =
  | { status: "ready"; bytes: Uint8Array<ArrayBuffer> }
  | { status: "failed"; code: BundleFailure };

export const validBundleRequest = (value: unknown): value is PdfBundleRequest =>
  v.is(request, value);
export const bundleRequestError = (
  value: PdfBundleRequest,
): BundleFailure | undefined => {
  const sources =
    value.type === "bates" ? [value.source] : value.sources.map((s) => s.file);
  if (sources.some((s) => s.size === 0)) {
    return "invalid";
  }
  if (sources.reduce((total, s) => total + s.size, 0) > BUNDLE_LIMITS.bytes) {
    return "limit";
  }
  return undefined;
};

export const validBundleReply = (value: unknown): value is PdfBundleReply => {
  if (value === null || typeof value !== "object" || !("status" in value)) {
    return false;
  }
  return (
    (value.status === "ready" &&
      "bytes" in value &&
      value.bytes instanceof Uint8Array &&
      value.bytes.buffer instanceof ArrayBuffer &&
      value.bytes.length > 0 &&
      value.bytes.length <= BUNDLE_LIMITS.outputBytes) ||
    (value.status === "failed" && "code" in value && v.is(errors, value.code))
  );
};
