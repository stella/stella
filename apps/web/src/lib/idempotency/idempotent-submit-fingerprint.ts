import { panic } from "better-result";

import { stableStringify } from "@stll/stable-stringify";
import type { StableStringifyInput } from "@stll/stable-stringify";

/** `fileToken` stands for a file in the submission. */
export const createSubmitFingerprint = (fileToken: (file: Blob) => string) => {
  const normalize = (value: unknown): StableStringifyInput => {
    if (value instanceof Blob) {
      return { submittedFile: fileToken(value) };
    }
    if (value instanceof Date) {
      return value.toJSON();
    }
    if (Array.isArray(value)) {
      return value.map(normalize);
    }
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value).map(([key, entry]) => [key, normalize(entry)]),
      );
    }
    if (
      value === null ||
      value === undefined ||
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean" ||
      typeof value === "bigint" ||
      typeof value === "symbol"
    ) {
      return value;
    }
    return panic("A create submission must contain serializable values");
  };
  return (body: unknown) => stableStringify(normalize(body));
};
