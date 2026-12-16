import * as v from "valibot";

import { STYLE_SET_EDITOR_LIMITS } from "@stll/api-contract/limits";

import { displayNameSchema, resourceIdSchema } from "@/api/lib/custom-schema";
import { expectedUpdatedAtSchema } from "@/api/lib/optimistic-concurrency";

const { fontFamilyMaxLength, fontSizePt, layoutPt } = STYLE_SET_EDITOR_LIMITS;
const fontFamilySchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(fontFamilyMaxLength),
);
const fontSizeSchema = v.pipe(
  v.number(),
  v.minValue(fontSizePt.min),
  v.maxValue(fontSizePt.max),
  v.multipleOf(fontSizePt.step),
);
const layoutPointSchema = v.pipe(
  v.number(),
  v.minValue(layoutPt.min),
  v.maxValue(layoutPt.max),
);
const alignmentSchema = v.picklist([
  "preserve",
  "left",
  "center",
  "right",
  "both",
]);

const paragraphStyleSchema = v.object({
  fontFamily: fontFamilySchema,
  fontSizePt: fontSizeSchema,
  bold: v.boolean(),
  alignment: alignmentSchema,
  spaceBeforePt: layoutPointSchema,
  spaceAfterPt: layoutPointSchema,
});

const numberedParagraphStyleSchema = v.intersect([
  paragraphStyleSchema,
  v.object({
    numberingFormat: v.picklist([
      "preserve",
      "decimal",
      "hierarchicalDecimal",
      "lowerLetterParenthetical",
      "lowerRomanParenthetical",
      "upperLetterParenthetical",
      "upperRoman",
    ]),
    indentLeftPt: layoutPointSchema,
    hangingPt: layoutPointSchema,
  }),
]);

export const styleSetEditorSettingsSchema = v.object({
  body: v.object({
    fontFamily: fontFamilySchema,
    fontSizePt: fontSizeSchema,
    alignment: alignmentSchema,
    lineSpacing: v.picklist([
      "preserve",
      "single",
      "onePoint15",
      "onePoint5",
      "double",
    ]),
    spaceAfterPt: layoutPointSchema,
  }),
  title: paragraphStyleSchema,
  level1: numberedParagraphStyleSchema,
  level2: numberedParagraphStyleSchema,
  level3: numberedParagraphStyleSchema,
  numbering: v.object({ enabled: v.boolean() }),
  page: v.object({
    paperSize: v.picklist(["preserve", "a4", "letter", "legal"]),
    orientation: v.picklist(["portrait", "landscape"]),
    marginTopPt: layoutPointSchema,
    marginBottomPt: layoutPointSchema,
    marginLeftPt: layoutPointSchema,
    marginRightPt: layoutPointSchema,
  }),
});

export type StyleSetEditorSettings = v.InferOutput<
  typeof styleSetEditorSettingsSchema
>;

export const createStyleSetFromEditorSchema = v.object({
  name: displayNameSchema(),
  settings: styleSetEditorSettingsSchema,
});

export const updateStyleSetFromEditorSchema = v.object({
  name: displayNameSchema(),
  expectedUpdatedAt: expectedUpdatedAtSchema,
  settings: styleSetEditorSettingsSchema,
});

const previewTextSchema = v.pipe(v.string(), v.minLength(1), v.maxLength(2000));
const styleSetPreviewContentSchema = v.object({
  title: previewTextSchema,
  introduction: previewTextSchema,
  investmentHeading: previewTextSchema,
  investmentBody: previewTextSchema,
  equityFinancingHeading: previewTextSchema,
  equityFinancingBody: previewTextSchema,
  conversionPriceHeading: previewTextSchema,
  conversionPriceBody: previewTextSchema,
  shareClassHeading: previewTextSchema,
  shareClassBody: previewTextSchema,
  liquidityEventHeading: previewTextSchema,
  liquidityEventBody: previewTextSchema,
  companyRepresentationsHeading: previewTextSchema,
  companyRepresentationsBody: previewTextSchema,
  generalHeading: previewTextSchema,
  generalBody: previewTextSchema,
});

const styleSetPreviewRequestProperties = {
  settings: styleSetEditorSettingsSchema,
  content: styleSetPreviewContentSchema,
};

export const styleSetPreviewFromEditorSchema = v.union([
  v.object({ ...styleSetPreviewRequestProperties, type: v.literal("stella") }),
  v.object({
    ...styleSetPreviewRequestProperties,
    type: v.literal("saved"),
    styleSetId: resourceIdSchema("styleSet"),
  }),
]);

export type StyleSetPreviewContent = v.InferOutput<
  typeof styleSetPreviewContentSchema
>;
