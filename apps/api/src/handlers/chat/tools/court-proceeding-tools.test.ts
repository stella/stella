import { panic } from "better-result";
import { expect, test } from "bun:test";

import { InfoSoudAPIError } from "@stll/infosoud";
import { rejectionOf } from "@stll/property-testing/rejection";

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
    );
    const execute =
      lookup_court_proceeding.execute ?? panic("Expected an executable tool");

    const failure = await rejectionOf(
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
    );
    expect(failure).toMatchObject({
      _tag: "ChatToolError",
      kind,
      message: expect.stringContaining(code),
    });
  },
);
