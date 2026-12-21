import * as v from "valibot";

import { normalizeUnicode } from "@stll/text-normalize";

export const keyPartSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.check(
    (value) =>
      value.isWellFormed() &&
      !/[\p{Cc}\p{Cf}]/u.test(value) &&
      value === normalizeUnicode(value, "NFC"),
    "Expected canonical provision identity",
  ),
);
