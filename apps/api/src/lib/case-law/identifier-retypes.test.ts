import { expect, test } from "bun:test";

import { PARSER_VERSIONS } from "@stll/case-law-ingestion-core/ingestion-constants";

import { IDENTIFIER_RETYPES } from "./identifier-retypes";

test("each retype names a parser version its adapter has reached", () => {
  for (const { adapterKey, sinceParserVersion } of IDENTIFIER_RETYPES) {
    expect(PARSER_VERSIONS[adapterKey]).toBeGreaterThanOrEqual(
      sinceParserVersion,
    );
  }
});

test("a retype moves a value to a different type", () => {
  for (const { from, to } of IDENTIFIER_RETYPES) {
    expect(from).not.toBe(to);
  }
});
