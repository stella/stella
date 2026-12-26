import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { registerPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { UNPACED_PUBLISHER_GATE } from "@stll/case-law-ingestion-core/test-fixtures/unpaced-publisher-gate";
import { assertProperty } from "@stll/property-testing";

import { isAdapterRecord as isRecord } from "./internal-helpers";
import { PublisherPageError, validatePublisherPage } from "./publisher-page";

registerPublisherRequestGate(UNPACED_PUBLISHER_GATE);

test("arbitrary response bodies only pass a JSON listing contract when they parse and contain its array", async () => {
  await assertProperty(
    "arbitrary response bodies only pass a JSON listing contract when they parse and contain its array",
    fc.property(
      fc.oneof(
        fc.string(),
        fc.json(),
        fc.array(fc.jsonValue()).map((items) => JSON.stringify({ items })),
      ),
      (body) => {
        const validated = validatePublisherPage({
          body,
          adapterKey: "cz-regional",
          cursor: null,
          isEmpty: (value) =>
            isRecord(value) &&
            Array.isArray(value["items"]) &&
            value["items"].length === 0,
          expectation: {
            kind: "json",
            shape: (value) => isRecord(value) && Array.isArray(value["items"]),
          },
        });
        if (validated.isErr()) {
          expect(validated.error).toBeInstanceOf(PublisherPageError);
          return;
        }
        const parsed: unknown = JSON.parse(body);
        expect(isRecord(parsed) && Array.isArray(parsed["items"])).toBe(true);
        expect(validated.value).toEqual(parsed);
      },
    ),
    { numRuns: 500 },
  );
});
