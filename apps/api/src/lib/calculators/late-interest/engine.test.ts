import { panic, Result } from "better-result";
import { beforeAll, describe, expect, test } from "bun:test";

import type {
  LateInterestAnswer,
  LateInterestRates,
  LateInterestRefusal,
  LateInterestRequest,
} from "@/api/lib/calculators/late-interest/engine";
import {
  calculateLateInterest,
  roundedInterest,
} from "@/api/lib/calculators/late-interest/engine";
import { publishedHistories } from "@/api/lib/reference-rates/published-history.test-helpers";

// Worked examples, each checked by hand against the statute and the rates the
// publishers list (ČNB repo history and ECB main refinancing rate, as served
// on 8 December 2026). Interest = principal × rate × days / 365, rounded to
// the minor unit per period.

let rates: LateInterestRates;

beforeAll(async () => {
  rates = await publishedHistories();
});

const request = (
  overrides: Partial<LateInterestRequest>,
): LateInterestRequest => ({
  jurisdiction: "CZ",
  relationship: "commercial",
  currency: "CZK",
  principal: "100000.00",
  dueDate: "2024-06-20",
  endDate: "2024-08-15",
  payments: [],
  expenses: [],
  ...overrides,
});

const answer = (input: LateInterestRequest): LateInterestAnswer => {
  const result = calculateLateInterest(input, rates);
  return Result.isOk(result)
    ? result.value
    : panic(`Expected an answer, got ${result.error.code}`);
};

const refusal = (
  input: LateInterestRequest,
  using: LateInterestRates = rates,
): LateInterestRefusal => {
  const result = calculateLateInterest(input, using);
  return Result.isError(result)
    ? result.error
    : panic("Expected a refusal, got an answer");
};

describe("Czech statutory interest (§ 1970 OZ, § 2 NV 351/2013 Sb.)", () => {
  test("a default spanning a half-year boundary keeps the rate of the half-year it began in", () => {
    // Default from 21 June 2024: repo rate for 1 January 2024 = 6.75 %
    // (from 22 December 2023), + 8 = 14.75 %, also after 1 July, when the
    // repo rate was already 4.75 %. 56 days: 100 000 × 14.75 % × 56 / 365
    // = 2 263.0137 → 2 263.01.
    const result = answer(request({}));
    expect(result.defaultStart).toBe("2024-06-21");
    expect(result.options).toHaveLength(1);
    const [option] = result.options;
    expect(option.periods).toEqual([
      {
        from: "2024-06-21",
        to: "2024-08-15",
        days: 56,
        principal: "100000.00",
        referenceDate: "2024-01-01",
        referenceRatePercent: "6.75",
        marginPercent: "8",
        ratePercent: "14.75",
        interest: "2263.01",
      },
    ]);
    expect(option.totals.interestAccrued).toBe("2263.01");
    expect(
      option.provisions.map(({ citation, appliedOn }) => [citation, appliedOn]),
    ).toEqual([
      ["§ 1970 zákona č. 89/2012 Sb., občanský zákoník", "2024-06-21"],
      ["§ 2 nařízení vlády č. 351/2013 Sb.", "2024-06-21"],
    ]);
    expect(result.sources.map(({ id }) => id)).toEqual(["cz-cnb-repo"]);
  });

  test("a repo rate change just before the half-year sets the next half-year's rate", () => {
    // Default from 5 July 2024: repo rate for 1 July 2024 = 4.75 % (cut on
    // 28 June 2024), + 8 = 12.75 %. 10 days: 1 000 × 12.75 % × 10 / 365
    // = 3.4931 → 3.49.
    const [option] = answer(
      request({
        principal: "1000",
        dueDate: "2024-07-04",
        endDate: "2024-07-14",
      }),
    ).options;
    expect(
      option.periods.map(({ ratePercent, days, interest }) => [
        ratePercent,
        days,
        interest,
      ]),
    ).toEqual([["12.75", 10, "3.49"]]);
  });

  test("a partial payment settles the interest first, then the principal (§ 1932 odst. 1)", () => {
    // Default from 1 April 2025 at 4.00 + 8 = 12 %.
    // 1 Apr–30 Apr, 30 days: 50 000 × 12 % × 30 / 365 = 493.1507 → 493.15.
    // 10 000 paid on 30 April: 493.15 to interest, 9 506.85 to principal.
    // 1 May–30 Jun, 61 days: 40 493.15 × 12 % × 61 / 365 = 812.0818 → 812.08.
    const [option] = answer(
      request({
        principal: "50000",
        dueDate: "2025-03-31",
        endDate: "2025-06-30",
        payments: [{ date: "2025-04-30", amount: "10000" }],
      }),
    ).options;
    expect(
      option.periods.map(({ from, to, principal, interest }) => [
        from,
        to,
        principal,
        interest,
      ]),
    ).toEqual([
      ["2025-04-01", "2025-04-30", "50000.00", "493.15"],
      ["2025-05-01", "2025-06-30", "40493.15", "812.08"],
    ]);
    expect(option.payments).toEqual([
      {
        date: "2025-04-30",
        amount: "10000.00",
        toExpenses: "0.00",
        toInterest: "493.15",
        toPrincipal: "9506.85",
        order: "interest-first",
      },
    ]);
    expect(option.totals).toEqual({
      expensesOutstanding: "0.00",
      interestAccrued: "1305.23",
      interestPaid: "493.15",
      interestOutstanding: "812.08",
      principalOutstanding: "40493.15",
    });
    expect(option.provisions.at(-1)).toMatchObject({
      citation: "§ 1932 odst. 1 zákona č. 89/2012 Sb., občanský zákoník",
      appliedOn: "2025-04-30",
      role: "payment-allocation",
    });
  });

  test("a consumer's partial payment settles the principal first (§ 1932 odst. 2)", () => {
    // Same debt, consumer debtor: 10 000 reduces the principal to 40 000.
    // 1 May–30 Jun: 40 000 × 12 % × 61 / 365 = 802.1918 → 802.19.
    const [option] = answer(
      request({
        relationship: "consumer",
        principal: "50000",
        dueDate: "2025-03-31",
        endDate: "2025-06-30",
        payments: [{ date: "2025-04-30", amount: "10000" }],
      }),
    ).options;
    expect(option.totals).toEqual({
      expensesOutstanding: "0.00",
      interestAccrued: "1295.34",
      interestPaid: "0.00",
      interestOutstanding: "1295.34",
      principalOutstanding: "40000.00",
    });
    expect(option.provisions.at(-1)?.citation).toBe(
      "§ 1932 odst. 2 zákona č. 89/2012 Sb., občanský zákoník",
    );
  });

  test("a consumer payment before 1 July 2021 followed the general order", () => {
    const [option] = answer(
      request({
        relationship: "consumer",
        principal: "10000",
        dueDate: "2021-05-31",
        endDate: "2021-07-31",
        payments: [{ date: "2021-06-15", amount: "1000" }],
      }),
    ).options;
    expect(option.payments.at(0)?.order).toBe("interest-first");
  });

  test("a default before the Civil Code took effect is refused with what to do next", () => {
    const refused = refusal(
      request({ dueDate: "2013-12-30", endDate: "2014-02-01" }),
    );
    expect(refused).toMatchObject({
      code: "regime_not_covered",
      coveredFrom: "2014-01-01",
    });
  });
});

describe("Slovak statutory interest", () => {
  test("civil: the ECB rate on the first day of default + 5 points, for the whole default", () => {
    // Default from 16 March 2023: ECB main refinancing rate 3.00 % (from
    // 8 February 2023; 3.50 % only from 22 March), + 5 = 8 %. 30 days:
    // 2 000 × 8 % × 30 / 365 = 13.1507 → 13.15.
    const result = answer(
      request({
        jurisdiction: "SK",
        relationship: "civil",
        currency: "EUR",
        principal: "2000",
        dueDate: "2023-03-15",
        endDate: "2023-04-14",
      }),
    );
    const [option] = result.options;
    expect(
      option.periods.map(({ referenceDate, ratePercent, days, interest }) => [
        referenceDate,
        ratePercent,
        days,
        interest,
      ]),
    ).toEqual([["2023-03-16", "8", 30, "13.15"]]);
    expect(option.provisions.map(({ citation }) => citation)).toEqual([
      "§ 517 ods. 2 zákona č. 40/1964 Zb., Občiansky zákonník",
      "§ 3 nariadenia vlády č. 87/1995 Z. z.",
    ]);
  });

  test("a consumer takes the civil rules and pays the principal first (§ 566 ods. 2)", () => {
    const [option] = answer(
      request({
        jurisdiction: "SK",
        relationship: "consumer",
        currency: "EUR",
        principal: "2000",
        dueDate: "2023-03-15",
        endDate: "2023-04-14",
        payments: [{ date: "2023-03-31", amount: "500" }],
      }),
    ).options;
    expect(option.payments.at(0)).toMatchObject({
      toInterest: "0.00",
      toPrincipal: "500.00",
      order: "principal-first",
    });
  });

  test("commercial: the creditor chooses between the half-yearly rate and a fixed one", () => {
    // Default from 1 June 2024, to 31 August 2024 (92 days).
    // Half-yearly (§ 1 ods. 1): 1 Jan 2024 ECB 4.50 % + 8 = 12.5 % for
    // June (30 days): 10 000 × 12.5 % × 30 / 365 = 102.7397 → 102.74;
    // 1 Jul 2024 ECB 4.25 % (cut on 12 June) + 8 = 12.25 % for July and
    // August (62 days): 10 000 × 12.25 % × 62 / 365 = 208.0822 → 208.08.
    // Fixed (§ 1 ods. 2): 1 Jun 2024 ECB 4.50 % + 9 = 13.5 % for 92 days:
    // 10 000 × 13.5 % × 92 / 365 = 340.2740 → 340.27.
    const result = answer(
      request({
        jurisdiction: "SK",
        relationship: "commercial",
        currency: "EUR",
        principal: "10000",
        dueDate: "2024-05-31",
        endDate: "2024-08-31",
      }),
    );
    const [halfYearly, fixed] = result.options;
    expect(halfYearly.id).toBe("half-yearly");
    expect(
      halfYearly.periods.map(
        ({ from, to, referenceDate, ratePercent, interest }) => [
          from,
          to,
          referenceDate,
          ratePercent,
          interest,
        ],
      ),
    ).toEqual([
      ["2024-06-01", "2024-06-30", "2024-01-01", "12.5", "102.74"],
      ["2024-07-01", "2024-08-31", "2024-07-01", "12.25", "208.08"],
    ]);
    expect(halfYearly.totals.interestAccrued).toBe("310.82");
    expect(fixed?.id).toBe("fixed");
    expect(
      fixed?.periods.map(({ ratePercent, days, interest }) => [
        ratePercent,
        days,
        interest,
      ]),
    ).toEqual([["13.5", 92, "340.27"]]);
  });

  test("commercial: a partial payment settles the interest first (§ 330 ods. 2)", () => {
    const [halfYearly] = answer(
      request({
        jurisdiction: "SK",
        relationship: "commercial",
        currency: "EUR",
        principal: "10000",
        dueDate: "2024-05-31",
        endDate: "2024-08-31",
        payments: [{ date: "2024-06-30", amount: "1000" }],
      }),
    ).options;
    expect(halfYearly.payments.at(0)).toMatchObject({
      toInterest: "102.74",
      toPrincipal: "897.26",
      order: "interest-first",
    });
  });

  test("commercial defaults before 2015 are refused (§ 3a NV 21/2013 Z. z.)", () => {
    expect(
      refusal(
        request({
          jurisdiction: "SK",
          relationship: "commercial",
          currency: "EUR",
          dueDate: "2014-11-30",
          endDate: "2015-02-01",
        }),
      ),
    ).toMatchObject({ code: "regime_not_covered", coveredFrom: "2015-01-01" });
  });
});

describe("German statutory interest (§§ 247, 288 BGB)", () => {
  test("commercial: nine points over the base rate of each half-year", () => {
    // Default from 1 June 2025. June, 30 days at 2.27 + 9 = 11.27 %:
    // 10 000 × 11.27 % × 30 / 365 = 92.6301 → 92.63. July and August, 62 days
    // at 1.27 + 9 = 10.27 %: 174.4493; the total 267.0795 → 267.08.
    const result = answer(
      request({
        jurisdiction: "DE",
        currency: "EUR",
        principal: "10000",
        dueDate: "2025-05-31",
        endDate: "2025-08-31",
      }),
    );
    expect(result.options).toHaveLength(1);
    const [option] = result.options;
    expect(
      option.periods.map(
        ({ from, to, referenceRatePercent, ratePercent, interest }) => [
          from,
          to,
          referenceRatePercent,
          ratePercent,
          interest,
        ],
      ),
    ).toEqual([
      ["2025-06-01", "2025-06-30", "2.27", "11.27", "92.63"],
      ["2025-07-01", "2025-08-31", "1.27", "10.27", "174.45"],
    ]);
    expect(option.totals.interestAccrued).toBe("267.08");
    expect(option.provisions.map(({ citation }) => citation)).toEqual([
      "§ 288 Abs. 1 Satz 1 BGB",
      "§ 288 Abs. 2 BGB",
      "§ 247 Abs. 1 BGB",
    ]);
    expect(result.sources.map(({ id }) => id)).toEqual(["de-bundesbank-base"]);
    expect(result.assumptions).toContainEqual({
      code: "payment-for-goods-or-services",
    });
  });

  test("consumer: a negative base rate lowers the five-point rate", () => {
    // 1 to 30 January 2022 at −0.88 + 5 = 4.12 %:
    // 1 000 × 4.12 % × 30 / 365 = 3.3863 → 3.39.
    const result = answer(
      request({
        jurisdiction: "DE",
        relationship: "consumer",
        currency: "EUR",
        principal: "1000",
        dueDate: "2021-12-31",
        endDate: "2022-01-30",
      }),
    );
    expect(result.options[0].periods).toMatchObject([
      { referenceRatePercent: "-0.88", ratePercent: "4.12", interest: "3.39" },
    ]);
    expect(result.assumptions).toContainEqual({ code: "not-consumer-loan" });
    expect(result.assumptions).not.toContainEqual({ code: "no-costs-owed" });
  });

  test("a consumer's partial payment settles the interest first (§ 367 Abs. 1)", () => {
    // June 2025, 30 days at 7.27 %: 10 000 × 7.27 % × 30 / 365 = 59.7534.
    const result = answer(
      request({
        jurisdiction: "DE",
        relationship: "consumer",
        currency: "EUR",
        principal: "10000",
        dueDate: "2025-05-31",
        endDate: "2025-06-30",
        payments: [{ date: "2025-06-30", amount: "1000" }],
      }),
    );
    expect(result.options[0].payments).toMatchObject([
      { toInterest: "59.75", toPrincipal: "940.25", order: "interest-first" },
    ]);
    expect(result.options[0].provisions.at(-1)?.citation).toBe(
      "§ 367 Abs. 1 BGB",
    );
    expect(result.assumptions).toContainEqual({ code: "no-costs-owed" });
  });

  test("a leap year spreads the rate over 366 days", () => {
    // 31 days of December 2023 at 3.12 + 5: 10 000 × 8.12 % × 31 / 365 =
    // 68.9644. 31 of January 2024 at 3.62 + 5: 10 000 × 8.62 % × 31 / 366 =
    // 73.0109. The total 141.9753 rounds to 141.98.
    const result = answer(
      request({
        jurisdiction: "DE",
        relationship: "consumer",
        currency: "EUR",
        principal: "10000",
        dueDate: "2023-11-30",
        endDate: "2024-01-31",
      }),
    );
    expect(
      result.options[0].periods.map(({ to, ratePercent, interest }) => [
        to,
        ratePercent,
        interest,
      ]),
    ).toEqual([
      ["2023-12-31", "8.12", "68.96"],
      ["2024-01-31", "8.62", "73.02"],
    ]);
    expect(result.assumptions).toContainEqual({
      code: "day-count-calendar-year",
    });
  });

  test("a payment settles legal expenses, then interest, then principal", () => {
    // Interest to 30 June 2025 is 59.75. Of 1 000, 480.85 settles the lawyer's
    // letter and 59.75 the interest; 459.40 reduces the principal. The expense
    // of 1 July arises after the payment and stays open.
    const result = answer(
      request({
        jurisdiction: "DE",
        relationship: "consumer",
        currency: "EUR",
        principal: "10000",
        dueDate: "2025-05-31",
        endDate: "2025-07-01",
        payments: [{ date: "2025-06-30", amount: "1000" }],
        expenses: [
          { date: "2025-07-01", amount: "38" },
          { date: "2025-06-10", amount: "480.85" },
        ],
      }),
    );
    expect(result.options[0].payments).toMatchObject([
      { toExpenses: "480.85", toInterest: "59.75", toPrincipal: "459.40" },
    ]);
    expect(result.options[0].totals).toMatchObject({
      principalOutstanding: "9540.60",
      expensesOutstanding: "38.00",
    });
    expect(result.assumptions).toContainEqual({ code: "expenses-recoverable" });
    expect(result.assumptions).not.toContainEqual({ code: "no-costs-owed" });
  });

  test("expenses are refused outside the default and outside Germany", () => {
    const expenses = [{ date: "2025-05-31", amount: "0" }];
    const german = {
      jurisdiction: "DE",
      currency: "EUR",
      dueDate: "2025-05-31",
      endDate: "2025-06-30",
    } as const;
    expect(refusal(request({ ...german, expenses }))).toMatchObject({
      issues: [
        { path: "expenses[0].date", code: "outside_default" },
        { path: "expenses[0].amount", code: "invalid_amount" },
      ],
    });
    expect(
      refusal(
        request({
          ...german,
          jurisdiction: "CZ",
          expenses: [{ date: "2025-06-10", amount: "10" }],
        }),
      ),
    ).toMatchObject({ issues: [{ path: "expenses", code: "not_supported" }] });
  });

  test("the EUR 40 lump sum is owed between businesses only", () => {
    const lumpSum = (relationship: "commercial" | "civil" | "consumer") =>
      answer(
        request({
          jurisdiction: "DE",
          relationship,
          currency: "EUR",
          dueDate: "2025-05-31",
          endDate: "2025-06-30",
        }),
      ).lumpSum;
    expect(lumpSum("commercial")).toMatchObject({
      amount: "40.00",
      provision: { citation: "§ 288 Abs. 5 Satz 1 BGB" },
    });
    expect(lumpSum("civil")).toBeNull();
    expect(lumpSum("consumer")).toBeNull();
  });

  test("the nine-point rate is refused for defaults before 29 July 2014", () => {
    const early = {
      jurisdiction: "DE",
      currency: "EUR",
      dueDate: "2014-07-27",
      endDate: "2014-09-01",
    } as const;
    expect(refusal(request(early))).toMatchObject({
      code: "regime_not_covered",
      coveredFrom: "2014-07-29",
    });
    expect(
      answer(request({ ...early, relationship: "consumer" })).options[0]
        .periods[0]?.ratePercent,
    ).toBe("4.27");
  });
});

describe("missing official data is never guessed", () => {
  test("no stored history answers rate unavailable", () => {
    expect(refusal(request({}), {})).toMatchObject({
      code: "rate_unavailable",
      series: "cz-cnb-repo",
      referenceDate: "2024-01-01",
      coveredThrough: null,
    });
  });

  test("a half-year past the stored coverage answers rate unavailable with the coverage date", () => {
    const stale: LateInterestRates = {
      "ecb-mro": {
        ...(rates["ecb-mro"] ?? panic("ECB fixture")),
        coveredThrough: "2024-12-31",
      },
    };
    expect(
      refusal(
        request({
          jurisdiction: "SK",
          relationship: "commercial",
          currency: "EUR",
          dueDate: "2024-11-30",
          endDate: "2025-02-01",
        }),
        stale,
      ),
    ).toMatchObject({
      code: "rate_unavailable",
      series: "ecb-mro",
      referenceDate: "2025-01-01",
      coveredThrough: "2024-12-31",
    });
  });
});

describe("input the calculator cannot use", () => {
  test("every unusable field is named at once", () => {
    const refused = refusal(
      request({
        currency: "kč",
        principal: "12 500,50",
        endDate: "2024-06-20",
        payments: [{ date: "2024-05-01", amount: "-5" }],
      }),
    );
    expect(refused.code).toBe("invalid_input");
    expect(
      refused.code === "invalid_input"
        ? refused.issues.map(({ path, code }) => [path, code])
        : [],
    ).toEqual([
      ["currency", "invalid_currency"],
      ["principal", "invalid_amount"],
      ["endDate", "not_in_default"],
      ["payments[0].date", "outside_default"],
      ["payments[0].amount", "invalid_amount"],
    ]);
  });

  test("a payment above what was owed names its own position", () => {
    const refused = refusal(
      request({
        principal: "1000",
        payments: [
          { date: "2024-08-01", amount: "10" },
          { date: "2024-07-01", amount: "5000" },
        ],
      }),
    );
    expect(
      refused.code === "invalid_input" ? refused.issues.at(0) : undefined,
    ).toMatchObject({
      path: "payments[1].amount",
      code: "exceeds_debt",
    });
  });
});

test("interest rounds half up to the minor unit", () => {
  // 10.00 at 18.25 % for one day is exactly half a minor unit and rounds
  // up; 9.99 falls just below the half and rounds down.
  expect(roundedInterest(1000n * 182_500n * 366n)).toBe(1n);
  expect(roundedInterest(999n * 182_500n * 366n)).toBe(0n);
});
