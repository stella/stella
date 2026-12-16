import * as v from "valibot";

import {
  NUMBER_SERIES_DOCUMENT_TYPES,
  NUMBER_SERIES_LIMITS,
} from "@stll/api-contract/billing";

import type {
  NumberSeries,
  NumberSeriesInput,
} from "@/lib/organization/number-series";
import { toSafeId } from "@/lib/safe-id";

export const NUMBER_SERIES_PADDING_OPTIONS = Array.from(
  {
    length:
      NUMBER_SERIES_LIMITS.paddingMax - NUMBER_SERIES_LIMITS.paddingMin + 1,
  },
  (_, index) => NUMBER_SERIES_LIMITS.paddingMin + index,
);
export const DEFAULT_NUMBER_SERIES_PATTERN = "{YYYY}-{SEQ}";

type NumberSeriesValidationMessages = {
  required: string;
  invalidField: string;
};
export const numberSeriesFormSchema = ({
  required,
  invalidField,
}: NumberSeriesValidationMessages) =>
  v.pipe(
    v.object({
      name: v.pipe(
        v.string(),
        v.trim(),
        v.nonEmpty(required),
        v.maxLength(NUMBER_SERIES_LIMITS.nameMaxLength, invalidField),
      ),
      documentType: v.picklist(NUMBER_SERIES_DOCUMENT_TYPES, invalidField),
      pattern: v.pipe(
        v.string(),
        v.trim(),
        v.minLength(NUMBER_SERIES_LIMITS.patternMinLength, invalidField),
        v.maxLength(NUMBER_SERIES_LIMITS.patternMaxLength, invalidField),
      ),
      padding: v.pipe(
        v.number(),
        v.integer(invalidField),
        v.minValue(NUMBER_SERIES_LIMITS.paddingMin, invalidField),
        v.maxValue(NUMBER_SERIES_LIMITS.paddingMax, invalidField),
      ),
      sellerProfileId: v.pipe(
        v.nullable(v.string()),
        v.transform((value) =>
          value === null || value.trim() === ""
            ? undefined
            : toSafeId<"sellerProfile">(value.trim()),
        ),
      ),
    }),
    v.transform(
      ({ sellerProfileId, ...value }) =>
        ({
          ...value,
          ...(sellerProfileId === undefined ? {} : { sellerProfileId }),
        }) satisfies NumberSeriesInput,
    ),
  );

type NumberSeriesPatchOptions = {
  original: NumberSeries;
  next: NumberSeriesInput;
};
export const numberSeriesPatch = ({
  original,
  next,
}: NumberSeriesPatchOptions) => ({
  ...(original.name === next.name ? {} : { name: next.name }),
  ...(original.pattern === next.pattern ? {} : { pattern: next.pattern }),
  ...(original.padding === next.padding ? {} : { padding: next.padding }),
  ...(original.sellerProfileId === (next.sellerProfileId ?? null)
    ? {}
    : { sellerProfileId: next.sellerProfileId ?? null }),
});
