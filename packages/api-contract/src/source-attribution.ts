import * as v from "valibot";

import { isOwnKey } from "./own-key";

export const SOURCE_LICENCES = {
  "AEBOE-IV.2": {
    label: "AEBOE IV.2",
    url: "https://www.boe.es/informacion/aviso_legal/index.php?lang=es",
    // The licence prescribes these Spanish phrases even in translated readers.
    credit: {
      language: "es",
      url: "https://www.boe.es",
      unmodified: "Fuente de los datos:",
      adapted: "Basado en datos de la",
    },
  },
  "CC0-1.0": {
    label: "CC0 1.0",
    url: "https://creativecommons.org/publicdomain/zero/1.0/",
  },
  "CC-BY-4.0": {
    label: "CC BY 4.0",
    url: "https://creativecommons.org/licenses/by/4.0/",
  },
  "CC-BY-SA-3.0": {
    label: "CC BY-SA 3.0",
    url: "https://creativecommons.org/licenses/by-sa/3.0/",
  },
  "CC-BY-SA-4.0": {
    label: "CC BY-SA 4.0",
    url: "https://creativecommons.org/licenses/by-sa/4.0/",
  },
} as const;

const licenceIds = Object.keys(SOURCE_LICENCES).filter((key) =>
  isOwnKey(SOURCE_LICENCES, key),
);
const publisher = v.pipe(v.string(), v.nonEmpty(), v.maxLength(512));
const adaptation = v.variant("type", [
  v.strictObject({ type: v.literal("unmodified") }),
  v.strictObject({ type: v.literal("adapted") }),
]);

export const sourceAttributionSchema = v.strictObject({
  publisher,
  licence: v.nullable(v.picklist(licenceIds)),
  adaptation,
  exceptionNote: v.optional(
    v.pipe(v.string(), v.nonEmpty(), v.maxLength(2048)),
  ),
});

export type SourceAttribution = v.InferOutput<typeof sourceAttributionSchema>;
