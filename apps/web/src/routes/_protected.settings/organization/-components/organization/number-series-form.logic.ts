import * as v from "valibot";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import {
  NUMBER_SERIES_DOCUMENT_TYPES,
  NUMBER_SERIES_LIMITS,
} from "@stll/api-contract/billing";
import {
  MAX_NUMBER_SEQUENCE,
  MIN_NUMBER_SEQUENCE,
} from "@stll/api-contract/number-sequence";

import type {
  NumberSeries,
  NumberSeriesDraft,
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
  invalidNextSequence: string;
};
export const numberSeriesFormSchema = ({
  required,
  invalidField,
  invalidNextSequence,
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
      // Empty keeps the count.
      nextSequence: v.pipe(
        v.string(),
        v.trim(),
        v.rawTransform(({ dataset, addIssue, NEVER }) => {
          if (dataset.value === "") {
            return undefined;
          }
          const sequence = parseIntegerToken(dataset.value, {
            sign: "unsigned",
            min: MIN_NUMBER_SEQUENCE,
            max: MAX_NUMBER_SEQUENCE,
          });
          if (sequence.isErr()) {
            addIssue({ message: invalidNextSequence });
            return NEVER;
          }
          return sequence.value;
        }),
      ),
    }),
    v.transform(
      ({ sellerProfileId, nextSequence, ...value }) =>
        ({
          ...value,
          ...(sellerProfileId === undefined ? {} : { sellerProfileId }),
          ...(nextSequence === undefined ? {} : { nextSequence }),
        }) satisfies NumberSeriesInput,
    ),
  );

/**
 * What the form would save, to preview its next number; null while a field the
 * number depends on is not valid. The name is not one of them.
 */
export const numberSeriesDraft = (
  schema: ReturnType<typeof numberSeriesFormSchema>,
  values: v.InferInput<ReturnType<typeof numberSeriesFormSchema>>,
  numberSeriesId: NumberSeries["id"] | undefined,
): NumberSeriesDraft | null => {
  const parsed = v.safeParse(schema, { ...values, name: "-" });
  if (!parsed.success || !parsed.output.pattern.includes("{SEQ}")) {
    return null;
  }
  const { name: _name, ...draft } = parsed.output;
  return {
    ...draft,
    ...(numberSeriesId === undefined ? {} : { numberSeriesId }),
  };
};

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
  ...(next.nextSequence === undefined
    ? {}
    : { nextSequence: next.nextSequence }),
});
