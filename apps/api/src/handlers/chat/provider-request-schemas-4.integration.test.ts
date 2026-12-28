import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty, propertyTestTimeout } from "@stll/property-testing";

import { registerProviderRequestSchemaShard } from "@/api/tests/helpers/provider-request-schemas-shard";

const suite = registerProviderRequestSchemaShard({
  file: import.meta.path,
  shard: 4,
});

for (const provider of suite.providers) {
  describe(provider, () => {
    test(
      "a turn with any user text holds to the provider's rules",
      async () => {
        await assertProperty(
          "a turn with any user text holds to the provider's rules",
          fc.asyncProperty(suite.userText, async (text) => {
            expect(await suite.turnViolations(provider, text)).toEqual([]);
          }),
          { numRuns: 2 },
        );
      },
      propertyTestTimeout(suite.conversationTimeoutMs),
    );
  });
}
