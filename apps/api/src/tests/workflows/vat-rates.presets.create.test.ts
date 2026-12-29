import { deepStrictEqual } from "node:assert";
import * as v from "valibot";

import { vatRates } from "@/api/db/schema";
import applyPreset from "@/api/handlers/vat-rates/presets/create";
import { vatRateSettings } from "@/api/tests/helpers/billing-settings-workflow";
import {
  billingActors,
  expectRefusals,
  FORBIDDEN,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  applyPreset,
  "the Polish statutory rates are added once, keep the firm's own Polish rate, and neither an intern nor an ordinary member can add them",
  async (verify, fixture) => {
    const actors = await billingActors(fixture);
    const { people, request, testDb } = actors;
    const { standard, reduced, read } = await vatRateSettings(actors);
    // The firm already keeps its own standard rate under the statutory code.
    const own = { ...standard, code: "pl-standard", rateBps: 2200 };
    await testDb.delete(vatRates);
    await testDb.insert(vatRates).values(
      [own, reduced].map((row) => ({
        ...row,
        name: row.code,
        organizationId: people.owner.organizationId,
      })),
    );
    const shown = async () => {
      const { rates, events } = await read();
      return {
        rates: new Set(
          [...rates].map(({ id: _generated, ...period }) => period),
        ),
        events: [...events].map(({ userId, action }) => ({ userId, action })),
      };
    };
    const input = (by: "intern" | "lawyer" | "owner") =>
      request(applyPreset, {
        by,
        method: "POST",
        route: "/v1/vat-rates/apply-preset",
        body: v.parse(applyPreset.config.body, { country: "PL" }),
      });
    const period = (code: string, rateBps: number) => ({
      code,
      rateBps,
      validFrom: "2011-01-01",
      validTo: null,
    });
    const { id: _own, ...ownPeriod } = own;
    const { id: _reduced, ...reducedPeriod } = reduced;
    const added = { userId: people.owner.userId, action: "create" };
    const after = {
      rates: new Set([
        ownPeriod,
        reducedPeriod,
        period("pl-reduced-8", 800),
        period("pl-reduced-5", 500),
      ]),
      events: [added, added],
    };
    await expectRefusals(applyPreset, shown, [
      { input: input("intern"), refusal: FORBIDDEN },
    ]);
    await verify({
      read: shown,
      before: { rates: new Set([ownPeriod, reducedPeriod]), events: [] },
      // The lawyer holds the member role, which reads and writes billing.
      refused: input("lawyer"),
      refusal: FORBIDDEN,
      retry: () => input("owner"),
      replay: "stored-response",
      success: { added: 2, skipped: 1 },
      after,
    });
    // A new request, not a repeated one, finds nothing left to add.
    await applyPreset.handler(input("owner"));
    deepStrictEqual(await shown(), after);
  },
);
