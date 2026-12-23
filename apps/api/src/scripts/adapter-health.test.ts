import { expect, mock, spyOn, test } from "bun:test";

import { getPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { rejectionOf } from "@stll/property-testing/rejection";

import * as maintenanceLane from "@/api/lib/case-law/maintenance-lane";

test("the report checks the database login at import and reuses the session", async () => {
  const interrupted = new DOMException(
    "Report query interrupted",
    "AbortError",
  );
  const transaction = mock(async () => {
    throw interrupted;
  });
  const openSession = spyOn(
    maintenanceLane,
    "openCaseLawReadOnlySession",
  ).mockResolvedValue({
    rootDb: { execute: transaction, transaction },
    ingestionDb: transaction,
  });
  try {
    const { buildReport } = await import("@/api/scripts/adapter-health");
    expect(openSession).toHaveBeenCalledTimes(1);
    expect(
      await rejectionOf(
        buildReport(24, { type: "all" }, getPublisherRequestGate()),
      ),
    ).toBe(interrupted);
    expect(
      await rejectionOf(
        buildReport(48, { type: "all" }, getPublisherRequestGate()),
      ),
    ).toBe(interrupted);
    expect(transaction).toHaveBeenCalledTimes(2);
    expect(openSession).toHaveBeenCalledTimes(1);
  } finally {
    openSession.mockRestore();
  }
});
