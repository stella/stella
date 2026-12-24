import { expect, test } from "bun:test";

import { APIError } from "@/lib/errors/api";

import { bookSearchFailureMessage } from "./book-search-failure";

test.each([
  ["library_edition_being_read", "internalLibrary.readAgainRunning"],
  ["library_edition_without_text", "internalLibrary.statusNotRead"],
  ["internal", "common.somethingWentWrong"],
] as const)("a search refused with %s has its own words", (code, message) => {
  expect(
    bookSearchFailureMessage(
      new APIError({ status: 409, code, message: "No" }),
    ),
  ).toBe(message);
});
