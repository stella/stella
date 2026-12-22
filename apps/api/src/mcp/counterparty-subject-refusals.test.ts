import { describe, expect, test } from "bun:test";

import { AGENT_INPUT_REFUSAL_REASON } from "@stll/agent-input";

import { toCounterpartyCheckSubject } from "@/api/mcp/matter-tools";

describe("check_counterparty subject refusals", () => {
  test("a company ID from a country the check does not read names subject.country", () => {
    const read = toCounterpartyCheckSubject({
      type: "company-id",
      company_id: "12345678",
      country: "DE",
    });
    expect(read.isErr() ? read.error.issues : undefined).toMatchObject([
      {
        path: "subject.country",
        reason: AGENT_INPUT_REFUSAL_REASON.notAdmitted,
      },
    ]);
  });

  test("a nationality that is no country code names subject.nationality_codes", () => {
    const read = toCounterpartyCheckSubject({
      type: "person",
      first_name: "Testovací",
      last_name: "Osoba",
      nationality_codes: ["CZ", "ZZ"],
    });
    expect(read.isErr() ? read.error.issues : undefined).toMatchObject([
      {
        path: "subject.nationality_codes",
        reason: AGENT_INPUT_REFUSAL_REASON.unrecognized,
      },
    ]);
  });
});
