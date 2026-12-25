import * as v from "valibot";

import { numberSeries, sellerProfiles, vatRates } from "@/api/db/schema";
import listSeries from "@/api/handlers/number-series/list";
import listIssuers from "@/api/handlers/seller-profiles/list";
import listRates from "@/api/handlers/vat-rates/list";
import { AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import {
  type billingActors,
  type rlsActors,
  shownBy,
} from "@/api/tests/helpers/rls-actors";

type Actors = Awaited<ReturnType<typeof billingActors | typeof rlsActors>>;

const page = <const TEntries extends v.ObjectEntries>(entries: TEntries) =>
  v.object({ items: v.array(v.object(entries)) });

/** Two rates of a firm, read as its administrator and a new invoice see them. */
export const vatRateSettings = async ({
  request,
  eventsAbout,
  people,
  testDb,
}: Actors) => {
  const rate = (code: string, rateBps: number) => ({
    id: createSafeId<"vatRate">(),
    code,
    rateBps,
    validFrom: "2025-01-01",
    validTo: null,
  });
  const standard = rate("standard", 2100);
  const reduced = rate("reduced", 1200);
  await testDb.insert(vatRates).values(
    [standard, reduced].map((row) => ({
      ...row,
      name: row.code,
      organizationId: people.owner.organizationId,
    })),
  );
  const read = async () => {
    const { items } = await shownBy(
      listRates,
      page({
        id: v.string(),
        code: v.string(),
        rateBps: v.number(),
        validFrom: v.string(),
        validTo: v.nullable(v.string()),
      }),
      request(listRates, {
        by: "owner",
        method: "GET",
        route: "/v1/vat-rates",
        query: {},
      }),
    );
    return {
      rates: new Set(items),
      events: await eventsAbout(AUDIT_RESOURCE_TYPE.VAT_RATE),
    };
  };
  return { standard, reduced, read };
};

/** Two issuers of a firm, the first of them its default. */
export const issuerSettings = async ({
  request,
  eventsAbout,
  people,
  testDb,
}: Actors) => {
  const issuer = (legalName: string, isDefault: boolean) => ({
    id: createSafeId<"sellerProfile">(),
    legalName,
    isDefault,
    vatPayer: false,
    vatId: null,
    iban: null,
  });
  const current = issuer("Kancelář Vltava", true);
  const branch = issuer("Kancelář Morava", false);
  await testDb.insert(sellerProfiles).values(
    [current, branch].map((row) => ({
      ...row,
      organizationId: people.owner.organizationId,
      defaultCurrency: "CZK",
    })),
  );
  const read = async () => {
    const { items } = await shownBy(
      listIssuers,
      page({
        id: v.string(),
        legalName: v.string(),
        isDefault: v.boolean(),
        vatPayer: v.boolean(),
        vatId: v.nullable(v.string()),
        iban: v.nullable(v.string()),
      }),
      request(listIssuers, {
        by: "owner",
        method: "GET",
        route: "/v1/seller-profiles",
        query: {},
      }),
    );
    return {
      issuers: new Set(items),
      events: await eventsAbout(AUDIT_RESOURCE_TYPE.SELLER_PROFILE),
    };
  };
  return { current, branch, read };
};

/** An invoice series that numbers by default, and one kept beside it. */
export const numberSeriesSettings = async ({
  request,
  eventsAbout,
  people,
  testDb,
}: Actors) => {
  const series = (name: string, isDefault: boolean) => ({
    id: createSafeId<"numberSeries">(),
    documentType: "invoice" as const,
    name,
    pattern: "{YYYY}-{SEQ}",
    padding: 3,
    isDefault,
  });
  const current = series("Domestic", true);
  const spare = series("Abroad", false);
  await testDb.insert(numberSeries).values(
    [current, spare].map((row) => ({
      ...row,
      organizationId: people.owner.organizationId,
    })),
  );
  const read = async () => {
    const { items } = await shownBy(
      listSeries,
      page({
        id: v.string(),
        documentType: v.string(),
        name: v.string(),
        pattern: v.string(),
        padding: v.number(),
        isDefault: v.boolean(),
      }),
      request(listSeries, {
        by: "owner",
        method: "GET",
        route: "/v1/number-series",
        query: {},
      }),
    );
    return {
      series: new Set(items),
      events: await eventsAbout(AUDIT_RESOURCE_TYPE.NUMBER_SERIES),
    };
  };
  return { current, spare, read };
};
