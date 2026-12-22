import * as v from "valibot";

import { displayNameSchema } from "./display-name";
import { uuidSchema } from "./uuid";

const label = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(256));
export const MAX_DESIGN_NAME_LENGTH = 80;
export const designName = v.pipe(
  displayNameSchema({ maxLength: MAX_DESIGN_NAME_LENGTH }),
  v.trim(),
  v.minLength(1),
);
export const designId = uuidSchema;
export const stationerySchema = v.variant("type", [
  v.strictObject({ type: v.literal("organization") }),
  v.strictObject({ type: v.literal("none") }),
  v.strictObject({ type: v.literal("named"), id: designId }),
]);
export type Stationery = v.InferOutput<typeof stationerySchema>;

const outline = { heading: label, subheading: label, paragraph: label };
export const documentStarterSchema = v.pipe(
  v.strictObject({
    cover: v.exactOptional(
      v.strictObject({ title: label, subtitle: v.exactOptional(label) }),
    ),
    contents: v.exactOptional(
      v.strictObject({ heading: label, placeholder: label }),
    ),
    body: v.exactOptional(
      v.variant("kind", [
        v.strictObject({ kind: v.literal("outline"), ...outline }),
        v.strictObject({
          kind: v.literal("agreement"),
          ...outline,
          signature: label,
        }),
      ]),
    ),
    annex: v.exactOptional(
      v.strictObject({
        label: v.pipe(
          label,
          v.check((value) => !/%[1-9]/u.test(value)),
        ),
        heading: label,
        paragraph: label,
      }),
    ),
  }),
  v.check(
    ({ cover, contents, body, annex }) =>
      body !== undefined ||
      annex !== undefined ||
      (cover !== undefined && contents === undefined),
  ),
);
export type DocumentStarter = v.InferOutput<typeof documentStarterSchema>;

// Presets retain choices only. Client names and document text belong to the issued copy.
export const designOptionsSchema = v.pipe(
  v.strictObject({
    styleSetId: v.nullable(designId),
    stationery: stationerySchema,
    body: v.picklist(["blank", "outline", "agreement"]),
    cover: v.boolean(),
    contents: v.boolean(),
    annex: v.boolean(),
  }),
  v.check(
    ({ body, contents, annex }) => !contents || body !== "blank" || annex,
  ),
);
export type DesignOptions = v.InferOutput<typeof designOptionsSchema>;

export const savedDesignSchema = v.strictObject({
  id: designId,
  name: designName,
  options: designOptionsSchema,
  isDefault: v.boolean(),
});
export type SavedDesign = v.InferOutput<typeof savedDesignSchema>;
