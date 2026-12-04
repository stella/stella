import { convertSchemaToJsonSchema } from "@tanstack/ai";
import { panic } from "better-result";
import { expect, test } from "bun:test";

import { InfoSoudAPIError } from "@stll/infosoud";
import { rejectionOf } from "@stll/property-testing/rejection";

import { isStandardSchemaInput } from "@/api/lib/tanstack-ai-schema";

import { createCourtProceedingTools } from "./court-proceeding-tools";

test.each([
  { status: 400, kind: "not-found", code: "not_found" },
  { status: 503, kind: "transient", code: "upstream_unavailable" },
])(
  "court lookups report $code as a failed chat tool execution",
  async ({ status, kind, code }) => {
    const { lookup_court_proceeding } = createCourtProceedingTools(
      "unobserved",
      {
        dependencies: {
          infoSoudClient: {
            buildCourtMap: async () => ({ NS: "Nejvyšší soud" }),
            searchCaseWithHearings: async () => {
              throw new InfoSoudAPIError({
                message: "Failed to fetch the proceeding",
                path: "/rizeni/vyhledej",
                responseBody: null,
                status,
              });
            },
          },
        },
      },
    );
    const execute =
      lookup_court_proceeding.execute ?? panic("Expected an executable tool");

    const failure = await rejectionOf(
      Promise.resolve(
        execute(
          {
            source: {
              type: "cz-infosoud",
              court: "NS",
              file_number: "30 Cdo 161/2024",
            },
          },
          { emitCustomEvent: () => undefined },
        ),
      ),
    );
    expect(failure).toMatchObject({
      _tag: "ChatToolError",
      kind,
      message: expect.stringContaining(code),
    });
  },
);

test("an explicit case-law source refuses ISIR before lookup", async () => {
  const { lookup_court_proceeding } = createCourtProceedingTools("unobserved", {
    sourceScope: "case-law",
  });
  const { description, inputSchema } = lookup_court_proceeding;
  if (!isStandardSchemaInput(inputSchema)) {
    panic("Expected a chat tool input validator");
  }
  const standard = inputSchema["~standard"];
  const input = { source: { type: "cz-isir", file_number: "invalid" } };
  expect(description).not.toContain("cz-isir");
  expect(convertSchemaToJsonSchema(inputSchema)).toMatchObject({
    properties: {
      source: { properties: { type: { enum: ["cz-infosoud"] } } },
    },
  });
  expect((await standard.validate(input)).issues).toBeDefined();
  expect(
    (
      await standard.validate({
        source: {
          type: "cz-infosoud",
          court: "NS",
          file_number: "30 Cdo 161/2024",
        },
      })
    ).issues,
  ).toBeUndefined();

  const execute =
    lookup_court_proceeding.execute ?? panic("Expected an executable tool");
  const failure = await rejectionOf(
    Promise.resolve(
      execute(
        {
          source: { type: "cz-isir", file_number: "invalid" },
        },
        { emitCustomEvent: () => undefined },
      ),
    ),
  );
  expect(failure).toMatchObject({
    _tag: "ChatToolError",
    kind: "unavailable",
    message: expect.stringContaining(
      "Clear the source selection to use cz-isir.",
    ),
  });
});

test("chat schema accepts a prefixed ISIR file number with an omitted or null court", async () => {
  const { inputSchema } =
    createCourtProceedingTools("unobserved").lookup_court_proceeding;
  if (!isStandardSchemaInput(inputSchema)) {
    panic("Expected a chat tool input validator");
  }
  const source = { type: "cz-isir", file_number: "KSPH 38 INS 1234/2024" };
  const omitted = await inputSchema["~standard"].validate({ source });
  const supplied = await inputSchema["~standard"].validate({
    source: { ...source, court: null },
  });
  expect(omitted.issues).toBeUndefined();
  expect(supplied.issues).toBeUndefined();
});
