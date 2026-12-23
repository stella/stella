import { afterEach, expect, mock, test } from "bun:test";
import { setImmediate } from "node:timers/promises";

import {
  type PublisherRequestGateConfig,
  registerPublisherRequestGate,
} from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { UNPACED_PUBLISHER_GATE } from "@stll/case-law-ingestion-core/test-fixtures/unpaced-publisher-gate";

import { reparseForDev } from "@/api/handlers/case-law/decisions/dev-reparse";
import { createSafeId } from "@/api/lib/branded-types";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock } from "@/api/tests/helpers/test-tool-set";

const testFetch = createTestFetch();
afterEach(() => {
  testFetch.restore();
  registerPublisherRequestGate(UNPACED_PUBLISHER_GATE);
});

test("a development re-parse waits for the publisher's slot before its one request", async () => {
  const events: string[] = [];
  registerPublisherRequestGate({
    createPublisherRequestSlot: ({ key }: PublisherRequestGateConfig) =>
      Object.assign(async () => {
        // A later turn of the loop, so a request that does not wait comes first.
        await setImmediate();
        events.push(key);
      }, UNPACED_PUBLISHER_GATE.createPublisherRequestSlot()),
    publisherGateReserves: () => true,
    openPublisherConnection: UNPACED_PUBLISHER_GATE.openPublisherConnection,
  });
  testFetch.set(
    asFetchMock(
      mock(async (_input: unknown, init?: RequestInit) => {
        events.push(`fetch ${init?.redirect ?? "follow"}`);
        return await Promise.resolve(new Response("short"));
      }),
    ),
  );

  expect(
    await reparseForDev({
      id: createSafeId<"caseLawDecision">(),
      adapterKey: "cz-nss",
      caseNumber: "1 As 1/2020",
      court: "Fixture court",
      decisionDate: null,
      decisionType: null,
      documentUrl: "https://vyhledavac.nssoud.cz/DokumentDetail/Index/1",
      ecli: null,
      metadata: null,
    }),
  ).toEqual({ status: "not-applicable" });
  expect(events).toEqual(["nssoud-cz", "fetch error"]);
});
