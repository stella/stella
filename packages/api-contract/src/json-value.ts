export type JsonValue =
  null | boolean | number | string | JsonObject | JsonValue[];
export type JsonObject = { [key: string]: JsonValue };

// Keep arbitrary JSON keys intact. A record parser can discard keys such as
// "constructor" even though they are valid names in imported custom metadata.
const isJsonValue = (value: unknown): value is JsonValue =>
  value === null ||
  typeof value === "boolean" ||
  typeof value === "string" ||
  (typeof value === "number" && Number.isFinite(value)) ||
  (Array.isArray(value) ? value.every(isJsonValue) : isJsonObject(value));

export const isJsonObject = (value: unknown): value is JsonObject =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === Object.prototype ||
    Object.getPrototypeOf(value) === null) &&
  Object.values(value).every(isJsonValue);
