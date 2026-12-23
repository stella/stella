import { expect, test } from "bun:test";

import { APIError } from "@/lib/errors/api";

import { importFailureMessage } from "./import-failure";

test.each([
  [
    "library_edition_files_incomplete",
    "internalLibrary.importEditionFilesIncomplete",
  ],
  ["library_edition_changed", "internalLibrary.importEditionChanged"],
] as const)("a file refused with %s has its own words", (code, message) => {
  expect(
    importFailureMessage(new APIError({ status: 409, code, message: "No" })),
  ).toBe(message);
});

test("only a refusal before saving says that nothing was saved", () => {
  expect(
    importFailureMessage(
      new APIError({
        status: 503,
        code: "upstream_unavailable",
        message: "Refused",
      }),
    ),
  ).toBe("internalLibrary.importNothingSaved");
  for (const error of [
    new APIError({ status: 503, message: "No code" }),
    new APIError({ status: 500, code: "internal", message: "Other" }),
    new TypeError("Not from the server"),
  ]) {
    expect(importFailureMessage(error)).toBe("common.unexpectedError");
  }
});
