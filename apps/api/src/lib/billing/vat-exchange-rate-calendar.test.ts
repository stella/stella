import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";

import type { VatRateCountry } from "@stll/invoicing";
import { Temporal } from "@stll/time";

import {
  fetchVatExchangeRate,
  type RateTransport,
  VatRateCurrencyError,
  VatRateMalformedError,
  VatRateNotPublishedError,
  VatRateUnavailableError,
} from "./vat-exchange-rates";

const answering =
  (text: string, status = 200): RateTransport =>
  async () =>
    Result.ok({ status, text });

const addDays = (date: string, days: number) =>
  Temporal.PlainDate.from(date).add({ days }).toString();

/** A source's answer whose only publication is dated `published`. */
const PUBLISHED_ON = {
  CZ: (published: string) =>
    `${published.split("-").toReversed().join(".")} #1\nzemě|měna|množství|kód|kurz\nUSA|dolar|1|USD|20,500`,
  SK: (published: string) =>
    JSON.stringify({
      dataSets: [
        { series: { "0:0:0:0:0": { observations: { "0": [1.16] } } } },
      ],
      structure: {
        dimensions: { observation: [{ values: [{ id: published }] }] },
      },
    }),
  PL: (published: string) =>
    JSON.stringify({
      rates: [{ no: "1/A/NBP", effectiveDate: published, mid: 3.65 }],
    }),
} as const satisfies Record<VatRateCountry, (published: string) => string>;

/**
 * Finalizing on `day` an invoice that needs that same day's rate, while the
 * source still shows an older one. On a working day the rate is yet to come,
 * so the invoice waits; on a day the source never publishes, the older rate
 * is the lawful one.
 */
const onDayWithoutItsOwnRate = async (country: VatRateCountry, day: string) => {
  const result = await fetchVatExchangeRate({
    country,
    currency: "USD",
    // SK and PL take the rate of the day before the tax point.
    referenceDate: country === "CZ" ? day : addDays(day, 1),
    today: day,
    transport: answering(PUBLISHED_ON[country](addDays(day, -5))),
  });
  if (result.isOk()) {
    return "takes the older rate";
  }
  return VatRateNotPublishedError.is(result.error)
    ? "waits"
    : panic("Unexpected exchange-rate error", result.error);
};

// Every date is a weekday, so only the holiday calendar can decide it.
const CLOSED_WEEKDAYS = {
  // Zákon 245/2000 Sb. § 1 and § 2.
  CZ: [
    "2026-01-01",
    "2026-04-03", // Good Friday
    "2026-04-06", // Easter Monday
    "2026-05-01",
    "2026-05-08",
    "2027-07-05",
    "2026-07-06",
    "2026-09-28",
    "2026-10-28",
    "2026-11-17",
    "2026-12-24",
    "2026-12-25",
    "2025-12-26",
  ],
  // The TARGET closing days.
  SK: [
    "2026-01-01",
    "2026-04-03",
    "2026-04-06",
    "2026-05-01",
    "2026-12-25",
    "2025-12-26",
  ],
  // Ustawa o dniach wolnych od pracy.
  PL: [
    "2026-01-01",
    "2026-01-06",
    "2026-04-06",
    "2026-05-01",
    "2027-05-03",
    "2026-06-04", // Corpus Christi
    "2025-08-15",
    "2027-11-01",
    "2026-11-11",
    "2025-12-24", // a holiday from 2025
    "2026-12-25",
    "2025-12-26",
  ],
} as const satisfies Record<VatRateCountry, readonly string[]>;

// Holidays of a neighbour, and the days around a movable one.
const WORKING_WEEKDAYS = {
  CZ: ["2026-01-02", "2026-01-06", "2026-04-02", "2026-04-07", "2026-06-04"],
  SK: ["2026-01-06", "2026-05-08", "2026-10-28", "2026-12-24"],
  PL: ["2026-04-03", "2026-05-08", "2026-06-05", "2024-12-24"],
} as const satisfies Record<VatRateCountry, readonly string[]>;

const cases = (days: Record<VatRateCountry, readonly string[]>) =>
  (["CZ", "SK", "PL"] as const).flatMap((country) =>
    days[country].map((day) => [country, day] as const),
  );

describe("days an official exchange rate is published", () => {
  test.each(cases(CLOSED_WEEKDAYS))(
    "%s: %s is a holiday, so the previous rate applies at once",
    async (country, day) => {
      expect(await onDayWithoutItsOwnRate(country, day)).toBe(
        "takes the older rate",
      );
    },
  );

  test.each(cases(WORKING_WEEKDAYS))(
    "%s: %s is a working day, so the invoice waits for its rate",
    async (country, day) => {
      expect(await onDayWithoutItsOwnRate(country, day)).toBe("waits");
    },
  );

  test("Saturday and Sunday have no rate of their own; Friday and Monday do", async () => {
    const outcomes = await Promise.all(
      ["2026-10-23", "2026-10-24", "2026-10-25", "2026-10-26"].map(
        async (day) => await onDayWithoutItsOwnRate("CZ", day),
      ),
    );
    expect(outcomes).toEqual([
      "waits",
      "takes the older rate",
      "takes the older rate",
      "waits",
    ]);
  });

  // Every Easter Sunday to 2050, taken from the paschal full moon tables.
  test.each([
    "2024-03-31",
    "2025-04-20",
    "2026-04-05",
    "2027-03-28",
    "2028-04-16",
    "2029-04-01",
    "2030-04-21",
    "2031-04-13",
    "2032-03-28",
    "2033-04-17",
    "2034-04-09",
    "2035-03-25",
    "2036-04-13",
    "2037-04-05",
    "2038-04-25",
    "2039-04-10",
    "2040-04-01",
    "2041-04-21",
    "2042-04-06",
    "2043-03-29",
    "2044-04-17",
    "2045-04-09",
    "2046-03-25",
    "2047-04-14",
    "2048-04-05",
    "2049-04-18",
    "2050-04-10",
  ])(
    "around Easter Sunday %s only Friday and Monday are closed",
    async (sunday) => {
      const around = await Promise.all(
        [-3, -2, 1, 2].map(
          async (days) =>
            await onDayWithoutItsOwnRate("SK", addDays(sunday, days)),
        ),
      );
      expect(around).toEqual([
        "waits",
        "takes the older rate",
        "takes the older rate",
        "waits",
      ]);
    },
  );
});

describe("which published rate an invoice takes", () => {
  test("PL: the last table strictly before the tax point, even when the tax point's own is listed (art. 31a ust. 1)", async () => {
    const result = await fetchVatExchangeRate({
      country: "PL",
      currency: "EUR",
      referenceDate: "2026-03-11",
      today: "2026-03-20",
      transport: answering(
        JSON.stringify({
          rates: [
            { no: "046/A/NBP/2026", effectiveDate: "2026-03-09", mid: 4.21 },
            { no: "047/A/NBP/2026", effectiveDate: "2026-03-10", mid: 4.22 },
            { no: "048/A/NBP/2026", effectiveDate: "2026-03-11", mid: 4.23 },
          ],
        }),
      ),
    });
    expect(result.unwrap()).toEqual({
      rate: "4.22",
      source: "NBP",
      effectiveDate: "2026-03-10",
      sourceReference: "047/A/NBP/2026",
    });
  });

  test("SK: a day listed without a rate is passed over for the one before it", async () => {
    const result = await fetchVatExchangeRate({
      country: "SK",
      currency: "USD",
      referenceDate: "2026-03-12",
      today: "2026-03-20",
      transport: answering(
        JSON.stringify({
          dataSets: [
            {
              series: {
                "0:0:0:0:0": { observations: { "0": [1.15], "1": [1.17] } },
              },
            },
          ],
          structure: {
            dimensions: {
              observation: [
                {
                  values: [
                    { id: "2026-03-09" },
                    { id: "2026-03-10" },
                    { id: "2026-03-11" },
                  ],
                },
              ],
            },
          },
        }),
      ),
    });
    expect(result.unwrap()).toMatchObject({
      rate: "1.17",
      effectiveDate: "2026-03-10",
    });
  });
});

describe("an answer without a usable rate issues nothing", () => {
  const CZ_ROW = "země|měna|množství|kód|kurz\nUSA|dolar";
  const ecb = (series: unknown, dates: unknown = [{ id: "2026-03-10" }]) =>
    JSON.stringify({
      dataSets: [{ series }],
      structure: { dimensions: { observation: [{ values: dates }] } },
    });

  test.each([
    ["CZ", "a file without a date", `#50\n${CZ_ROW}|1|USD|20,5`, "malformed"],
    ["CZ", "no unit count", `11.03.2026\n${CZ_ROW}||USD|20,5`, "malformed"],
    ["CZ", "a decimal unit", `11.03.2026\n${CZ_ROW}|1.5|USD|20,5`, "malformed"],
    ["CZ", "no rate", `11.03.2026\n${CZ_ROW}|1|USD|`, "malformed"],
    ["CZ", "a rate of zero", `11.03.2026\n${CZ_ROW}|1|USD|0`, "malformed"],
    ["CZ", "an empty file", "", "currency"],
    ["SK", "text instead of data", "<html></html>", "malformed"],
    ["SK", "another series", ecb({}), "currency"],
    [
      "SK",
      "a series without rates",
      ecb({ "0:0:0:0:0": { observations: {} } }),
      "currency",
    ],
    [
      "SK",
      "a rate of zero",
      ecb({ "0:0:0:0:0": { observations: { "0": [0] } } }),
      "malformed",
    ],
    ["PL", "no table", JSON.stringify({ rates: [] }), "currency"],
    [
      "PL",
      "a rate of zero",
      JSON.stringify({
        rates: [{ no: "1/A/NBP", effectiveDate: "2026-03-10", mid: 0 }],
      }),
      "malformed",
    ],
  ] as const)("%s: %s", async (country, _name, text, kind) => {
    const result = await fetchVatExchangeRate({
      country,
      currency: "USD",
      referenceDate: "2026-03-11",
      today: "2026-03-20",
      transport: answering(text),
    });
    expect(result.isErr() && result.error).toBeInstanceOf(
      kind === "malformed" ? VatRateMalformedError : VatRateCurrencyError,
    );
  });

  test("ČNB answers no 404 for a currency, so there it means an outage; so does any redirect", async () => {
    for (const status of [404, 300, 199]) {
      const result = await fetchVatExchangeRate({
        country: "CZ",
        currency: "USD",
        referenceDate: "2026-03-11",
        today: "2026-03-20",
        transport: answering(PUBLISHED_ON.CZ("2026-03-11"), status),
      });
      expect(result.isErr() && result.error).toBeInstanceOf(
        VatRateUnavailableError,
      );
    }
  });

  test.each(["CZ", "SK", "PL"] as const)(
    "%s: a source that cannot be reached is an outage",
    async (country) => {
      const outage = new VatRateUnavailableError({ message: "No answer" });
      const result = await fetchVatExchangeRate({
        country,
        currency: "USD",
        referenceDate: "2026-03-11",
        today: "2026-03-20",
        transport: async () => Result.err(outage),
      });
      expect(result.isErr() && result.error).toBe(outage);
    },
  );
});
