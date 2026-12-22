import { panic } from "better-result";

/** CSV text and versioned JSON documents have already passed through the API decoder. */
export const exportBlob = (
  format: "csv" | "json",
  data: string | { readonly version: number },
  indent?: number,
) => {
  if (format === "csv") {
    if (typeof data !== "string") {
      return panic("Expected CSV export text");
    }
    return new Blob([data], { type: "text/csv; charset=utf-8" });
  }
  if (typeof data === "string") {
    return panic("Expected a versioned JSON export");
  }
  return new Blob([JSON.stringify(data, null, indent)], {
    type: "application/json; charset=utf-8",
  });
};
