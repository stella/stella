import { describe, expect, test } from "bun:test";

import {
  addCents,
  applyMarkupCents,
  cents,
  currencyCents,
  MoneyTotals,
  negateCents,
  prorateHourlyCents,
  subtractCents,
  timeEntryAmount,
  unsafeCents,
} from ".";
import type { CentsAmount } from ".";

describe("minor-unit billing arithmetic", () => {
  test("rounds prorated hourly rates without floating point cent drift", () => {
    expect(
      prorateHourlyCents({ billedMinutes: 11, hourlyRateCents: cents(150) }),
    ).toBe(cents(28));
    expect(
      prorateHourlyCents({ billedMinutes: 11, hourlyRateCents: cents(330) }),
    ).toBe(cents(61));
  });

  test("rounds expense markup without floating point cent drift", () => {
    expect(
      applyMarkupCents({ amountCents: cents(25), markupPercent: 82 }),
    ).toBe(cents(46));
    expect(
      applyMarkupCents({ amountCents: cents(50), markupPercent: 13 }),
    ).toBe(cents(57));
  });

  test("rejects invalid billing inputs", () => {
    expect(() =>
      prorateHourlyCents({
        billedMinutes: Number.parseFloat("1.5"),
        hourlyRateCents: cents(100),
      }),
    ).toThrow("non-negative integer");
    expect(() =>
      applyMarkupCents({ amountCents: cents(100), markupPercent: -1 }),
    ).toThrow("non-negative integer");
  });
});

// Deterministic LCG so a fuzz failure is reproducible, never flaky.
const LCG_MODULUS = 2 ** 32;
const LCG_MULTIPLIER = 1_664_525;
const LCG_INCREMENT = 1_013_904_223;

const makePrng = (seed: number) => {
  let state = Math.trunc(seed) % LCG_MODULUS;
  if (state < 0) {
    state += LCG_MODULUS;
  }
  return () => {
    state = (state * LCG_MULTIPLIER + LCG_INCREMENT) % LCG_MODULUS;
    return state / LCG_MODULUS;
  };
};

describe("cents() brand constructor", () => {
  test("accepts integer-valued floats and zero", () => {
    expect(cents(0)).toBe(cents(0));
    expect(cents(Number.parseFloat("2.0"))).toBe(cents(2));
  });

  test("rejects non-integer, NaN and infinite inputs", () => {
    for (const bad of [
      Number.parseFloat("0.5"),
      -Number.parseFloat("0.0001"),
      Number.NaN,
      Infinity,
      -Infinity,
    ]) {
      expect(() => cents(bad)).toThrow("integer minor units");
    }
  });

  test("rejects an integer past the safe range, where +1 stops moving", () => {
    // 2^53 is an integer to `Number.isInteger`, and 2^53 + 1 is the same
    // double, so a total that reached here would silently stop adding up.
    expect(Number.MAX_SAFE_INTEGER + 1).toBe(Number.MAX_SAFE_INTEGER + 2);
    for (const bad of [
      Number.MAX_SAFE_INTEGER + 1,
      Number.MIN_SAFE_INTEGER - 1,
      2 ** 60,
    ]) {
      expect(() => cents(bad)).toThrow("safe integer minor units");
    }
    expect(cents(Number.MAX_SAFE_INTEGER)).toBe(
      unsafeCents(Number.MAX_SAFE_INTEGER),
    );
  });

  test("unsafeCents is a pure brand attach with no rounding", () => {
    // Documented escape hatch: it must not silently coerce; the value
    // passes through verbatim (callers assert validity themselves).
    expect(unsafeCents(1234)).toBe(cents(1234));
  });
});

describe("prorateHourlyCents invariants", () => {
  test("keeps the rounding boundary exact when the intermediate sum exceeds safe integers", () => {
    const rate = cents(9_007_199_254_740_989);
    const expected = cents(150_119_987_579_016);
    expect(Math.floor((rate + 30) / 60)).not.toBe(expected);
    expect(
      prorateHourlyCents({ billedMinutes: 1, hourlyRateCents: rate }),
    ).toBe(expected);
    expect(
      prorateHourlyCents({
        billedMinutes: 60,
        hourlyRateCents: cents(Number.MAX_SAFE_INTEGER),
      }),
    ).toBe(cents(Number.MAX_SAFE_INTEGER));
  });

  test("INVARIANT: full-range safe rates satisfy the integer rounding interval", () => {
    const rand = makePrng(6_220_035);
    for (let n = 0; n < 5000; n++) {
      const billedMinutes = 1 + Math.floor(rand() * 60);
      const hourlyRateCents = cents(
        Math.floor(rand() * Number.MAX_SAFE_INTEGER),
      );
      const result = prorateHourlyCents({ billedMinutes, hourlyRateCents });
      const residual =
        BigInt(billedMinutes) * BigInt(hourlyRateCents) - 60n * BigInt(result);
      expect(residual >= -30n && residual < 30n).toBe(true);
      expect(Number.isSafeInteger(result)).toBe(true);
    }
  });

  test("refuses unsafe inputs and outputs instead of returning rounded money", () => {
    expect(() =>
      prorateHourlyCents({
        billedMinutes: Number.MAX_SAFE_INTEGER + 1,
        hourlyRateCents: cents(0),
      }),
    ).toThrow("within the safe range");
    expect(() =>
      prorateHourlyCents({
        billedMinutes: 61,
        hourlyRateCents: cents(Number.MAX_SAFE_INTEGER),
      }),
    ).toThrow("safe integer minor units");
  });

  test("zero minutes or zero rate yields zero", () => {
    expect(
      prorateHourlyCents({ billedMinutes: 0, hourlyRateCents: cents(500) }),
    ).toBe(cents(0));
    expect(
      prorateHourlyCents({ billedMinutes: 90, hourlyRateCents: cents(0) }),
    ).toBe(cents(0));
  });

  test("rounds an exact half-cent UP (round-half-up, not banker's)", () => {
    // minutes * rate === 30 ==> exact 0.5 cents ==> must round to 1.
    expect(
      prorateHourlyCents({ billedMinutes: 1, hourlyRateCents: cents(30) }),
    ).toBe(cents(1));
    // minutes * rate === 90 ==> exact 1.5 cents ==> must round to 2.
    expect(
      prorateHourlyCents({ billedMinutes: 1, hourlyRateCents: cents(90) }),
    ).toBe(cents(2));
    // Just below the half (29/60 = 0.483) must round down to 0.
    expect(
      prorateHourlyCents({ billedMinutes: 1, hourlyRateCents: cents(29) }),
    ).toBe(cents(0));
  });

  test("INVARIANT: result is the exact round-half-up of (minutes*rate)/60", () => {
    const rand = makePrng(6_220_033);
    for (let n = 0; n < 5000; n++) {
      const billedMinutes = Math.floor(rand() * 600); // up to 10h
      const rate = Math.floor(rand() * 500_000); // up to $5000/h
      const r = prorateHourlyCents({
        billedMinutes,
        hourlyRateCents: cents(rate),
      });
      const x = billedMinutes * rate;
      // floor((x+30)/60) === r  <=>  60r-30 <= x < 60r+30
      const d = x - 60 * r;
      expect(d).toBeGreaterThanOrEqual(-30);
      expect(d).toBeLessThan(30);
      expect(Number.isInteger(r)).toBe(true);
    }
  });

  test("INVARIANT: non-decreasing in minutes and in rate", () => {
    const rate = cents(317);
    let prev = -1;
    for (let m = 0; m <= 480; m++) {
      const v = prorateHourlyCents({ billedMinutes: m, hourlyRateCents: rate });
      expect(v).toBeGreaterThanOrEqual(prev);
      prev = v;
    }
    const minutes = 137;
    prev = -1;
    for (let rc = 0; rc <= 2000; rc++) {
      const v = prorateHourlyCents({
        billedMinutes: minutes,
        hourlyRateCents: cents(rc),
      });
      expect(v).toBeGreaterThanOrEqual(prev);
      prev = v;
    }
  });

  test("stays exact for large but realistic invoices (no float drift)", () => {
    // 100h at $9,999.99/h: product is ~6e9, well under MAX_SAFE_INTEGER.
    const r = prorateHourlyCents({
      billedMinutes: 6000,
      hourlyRateCents: cents(999_999),
    });
    const x = 6000 * 999_999;
    expect(r).toBe(cents(Math.floor((x + 30) / 60)));
    expect(Number.isSafeInteger(r)).toBe(true);
  });

  test("rejects non-integer or negative minutes", () => {
    expect(() =>
      prorateHourlyCents({ billedMinutes: -1, hourlyRateCents: cents(100) }),
    ).toThrow("non-negative integer");
    expect(() =>
      prorateHourlyCents({
        billedMinutes: Number.parseFloat("1.1"),
        hourlyRateCents: cents(100),
      }),
    ).toThrow("non-negative integer");
  });

  test("rejects a negative rate", () => {
    expect(() =>
      prorateHourlyCents({ billedMinutes: 60, hourlyRateCents: cents(-1) }),
    ).toThrow("non-negative integer");
  });
});

describe("applyMarkupCents invariants", () => {
  test("zero markup preserves full-range minor units despite a product above safe integers", () => {
    expect(
      applyMarkupCents({
        amountCents: cents(Number.MAX_SAFE_INTEGER),
        markupPercent: 0,
      }),
    ).toBe(cents(Number.MAX_SAFE_INTEGER));
    expect(
      applyMarkupCents({
        amountCents: cents(Number.MAX_SAFE_INTEGER - 1),
        markupPercent: 0,
      }),
    ).toBe(cents(Number.MAX_SAFE_INTEGER - 1));
  });

  test("INVARIANT: large marked-up amounts satisfy the exact integer rounding interval", () => {
    const rand = makePrng(6_220_036);
    for (let n = 0; n < 5000; n++) {
      const markupPercent = Math.floor(rand() * 300);
      // The amount is bounded so the final marked-up result remains safely representable.
      const ceiling = Number(
        (BigInt(Number.MAX_SAFE_INTEGER) * 100n) /
          (100n + BigInt(markupPercent)),
      );
      const amountCents = cents(Math.floor(rand() * ceiling));
      const result = applyMarkupCents({ amountCents, markupPercent });
      const residual =
        BigInt(amountCents) * (100n + BigInt(markupPercent)) -
        100n * BigInt(result);
      expect(residual >= -50n && residual < 50n).toBe(true);
      expect(Number.isSafeInteger(result)).toBe(true);
    }
  });

  test("refuses unsafe markup inputs and overflowing results", () => {
    expect(() =>
      applyMarkupCents({
        amountCents: cents(0),
        markupPercent: Number.MAX_SAFE_INTEGER + 1,
      }),
    ).toThrow("within the safe range");
    expect(() =>
      applyMarkupCents({
        amountCents: cents(Number.MAX_SAFE_INTEGER),
        markupPercent: 1,
      }),
    ).toThrow("safe integer minor units");
  });

  test("IDENTITY: zero markup returns the amount unchanged", () => {
    const rand = makePrng(1_959_802);
    for (let n = 0; n < 1000; n++) {
      const amount = Math.floor(rand() * 1_000_000);
      expect(
        applyMarkupCents({ amountCents: cents(amount), markupPercent: 0 }),
      ).toBe(cents(amount));
    }
  });

  test("rounds an exact half-cent UP", () => {
    // 1 cent + 50% = 1.5 ==> 2.
    expect(applyMarkupCents({ amountCents: cents(1), markupPercent: 50 })).toBe(
      cents(2),
    );
    // 2 cents + 25% = 2.5 ==> 3.
    expect(applyMarkupCents({ amountCents: cents(2), markupPercent: 25 })).toBe(
      cents(3),
    );
  });

  test("INVARIANT: result is the exact round-half-up of amount*(100+markup)/100", () => {
    const rand = makePrng(6_220_034);
    for (let n = 0; n < 5000; n++) {
      const amount = Math.floor(rand() * 500_000);
      const markup = Math.floor(rand() * 300); // up to +300%
      const r = applyMarkupCents({
        amountCents: cents(amount),
        markupPercent: markup,
      });
      const p = amount * (100 + markup);
      const d = p - 100 * r;
      expect(d).toBeGreaterThanOrEqual(-50);
      expect(d).toBeLessThan(50);
    }
  });

  test("INVARIANT: non-decreasing in markup and never below the base amount", () => {
    const amount = cents(733);
    let prev = -1;
    for (let mk = 0; mk <= 500; mk++) {
      const v = applyMarkupCents({ amountCents: amount, markupPercent: mk });
      expect(v).toBeGreaterThanOrEqual(prev);
      expect(v).toBeGreaterThanOrEqual(amount);
      prev = v;
    }
  });

  test("rejects negative or non-integer inputs", () => {
    expect(() =>
      applyMarkupCents({
        amountCents: cents(100),
        markupPercent: Number.parseFloat("1.5"),
      }),
    ).toThrow("non-negative integer");
    expect(() =>
      applyMarkupCents({ amountCents: cents(100), markupPercent: Infinity }),
    ).toThrow("non-negative integer");
    expect(() =>
      applyMarkupCents({ amountCents: cents(-1), markupPercent: 10 }),
    ).toThrow("non-negative integer");
  });
});

describe("currencyCents() and addCents()", () => {
  test("currencyCents rejects an empty currency code", () => {
    expect(() => currencyCents("", 100)).toThrow("non-empty code");
  });

  test("addCents sums two amounts of the same currency", () => {
    const a = currencyCents("USD", 150);
    const b = currencyCents("USD", 275);
    expect(addCents(a, b)).toBe(currencyCents("USD", 425));
  });

  test("addCents rejects a bad minor-unit amount at construction", () => {
    expect(() => currencyCents("USD", 1.5)).toThrow("integer minor units");
  });

  test("INVARIANT: addCents is commutative and associative", () => {
    const rand = makePrng(4_611_812);
    for (let n = 0; n < 2000; n++) {
      const x = currencyCents("USD", Math.floor(rand() * 1_000_000));
      const y = currencyCents("USD", Math.floor(rand() * 1_000_000));
      const z = currencyCents("USD", Math.floor(rand() * 1_000_000));
      expect(addCents(x, y)).toBe(addCents(y, x));
      expect(addCents(addCents(x, y), z)).toBe(addCents(x, addCents(y, z)));
    }
  });
});

// Typecheck-only contract: these invalid calls must stay rejected without
// masquerading as runtime tests. Exported so the compiler keeps checking it.
export const assertAddCentsTypeSafety = (currency: "USD" | "EUR"): void => {
  const usd = currencyCents("USD", 100);
  const eur = currencyCents("EUR", 100);
  // @ts-expect-error - currencies differ
  addCents(usd, eur);

  const dynamicCurrency: string = "USD";
  const dynamicA = currencyCents(dynamicCurrency, 100);
  const dynamicB = currencyCents(dynamicCurrency, 200);
  // @ts-expect-error - a wide currency cannot prove equality
  addCents(dynamicA, dynamicB);

  const unionA = currencyCents(currency, 100);
  const unionB = currencyCents(currency, 200);
  // @ts-expect-error - a currency union cannot prove equality
  addCents(unionA, unionB);
};

describe("subtractCents() and negateCents()", () => {
  test("subtractCents takes one amount from another of the same currency", () => {
    const a = currencyCents("CZK", 150);
    const b = currencyCents("CZK", 275);
    expect(subtractCents(a, b)).toBe(currencyCents("CZK", -125));
    expect(subtractCents(b, a)).toBe(currencyCents("CZK", 125));
  });

  test("negateCents flips the sign and never yields negative zero", () => {
    expect(negateCents(currencyCents("CZK", 24))).toBe(
      currencyCents("CZK", -24),
    );
    expect(negateCents(currencyCents("CZK", -24))).toBe(
      currencyCents("CZK", 24),
    );
    expect(Object.is(negateCents(currencyCents("CZK", 0)), 0)).toBe(true);
  });

  test("INVARIANT: subtraction undoes addition and equals adding the negation", () => {
    const rand = makePrng(7_340_211);
    for (let n = 0; n < 2000; n++) {
      const x = currencyCents("USD", Math.floor((rand() - 0.5) * 2_000_000));
      const y = currencyCents("USD", Math.floor((rand() - 0.5) * 2_000_000));
      expect(subtractCents(addCents(x, y), y)).toBe(x);
      expect(subtractCents(x, y)).toBe(addCents(x, negateCents(y)));
      expect(negateCents(negateCents(x))).toBe(x);
    }
  });
});

// Typecheck-only contract, as for addCents; exported for the same reason.
export const assertSubtractCentsTypeSafety = (
  currency: "USD" | "EUR",
): void => {
  const usd = currencyCents("USD", 100);
  const eur = currencyCents("EUR", 100);
  // @ts-expect-error - currencies differ
  subtractCents(usd, eur);

  const dynamicCurrency: string = "USD";
  const dynamic = currencyCents(dynamicCurrency, 100);
  // @ts-expect-error - a wide currency cannot prove equality
  subtractCents(dynamic, dynamic);
  // @ts-expect-error - a wide currency is not a single currency
  negateCents(dynamic);

  const union = currencyCents(currency, 100);
  // @ts-expect-error - a currency union cannot prove equality
  subtractCents(union, union);
  // @ts-expect-error - a currency union is not a single currency
  negateCents(union);
};

describe("MoneyTotals", () => {
  test("an empty accumulator has no entries", () => {
    expect(new MoneyTotals().entries()).toEqual([]);
  });

  test("rejects an empty currency code", () => {
    expect(() => new MoneyTotals().add("", cents(100))).toThrow(
      "non-empty code",
    );
  });

  test("INVARIANT: entries() total per currency equals the sum of that currency's rows, regardless of insertion order", () => {
    const rand = makePrng(7_310_552);
    const currencies = ["USD", "EUR", "CZK", "GBP"];

    for (let trial = 0; trial < 200; trial++) {
      const rows: { currency: string; amount: number }[] = [];
      const rowCount = Math.floor(rand() * 40);
      for (let i = 0; i < rowCount; i++) {
        rows.push({
          currency: pickCurrency(currencies, rand),
          amount: Math.floor(rand() * 10_000),
        });
      }

      const expected = new Map<string, CentsAmount>();
      for (const row of rows) {
        expected.set(
          row.currency,
          cents((expected.get(row.currency) ?? 0) + row.amount),
        );
      }

      // Two independent random permutations of the same rows must produce
      // identical totals: MoneyTotals must be permutation-invariant.
      const shuffled = shuffle(rows, rand);
      const totals = new MoneyTotals();
      for (const row of shuffled) {
        totals.add(row.currency, cents(row.amount));
      }

      const actual = new Map(
        totals.entries().map((e) => [e.currency, e.amountCents]),
      );
      expect(actual.size).toBe(expected.size);
      for (const [currency, sum] of expected) {
        expect(actual.get(currency)).toBe(sum);
      }

      // entries() itself is always sorted, independent of insertion order.
      const currenciesOut = totals.entries().map((e) => e.currency);
      expect(currenciesOut).toEqual([...currenciesOut].toSorted());
    }
  });
});

function pickCurrency(
  currencies: readonly string[],
  rand: () => number,
): string {
  const currency = currencies.at(Math.floor(rand() * currencies.length));
  if (currency === undefined) {
    throw new Error("pickCurrency: index out of bounds");
  }
  return currency;
}

function shuffle<T>(items: readonly T[], rand: () => number): T[] {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const itemAtI = at(result, i);
    result[i] = at(result, j);
    result[j] = itemAtI;
  }
  return result;
}

function at<T>(items: readonly T[], index: number): T {
  const value = items.at(index);
  if (value === undefined) {
    throw new Error(`at: index ${index} out of bounds`);
  }
  return value;
}

describe("recorded time charges", () => {
  test.each([0, 1, 10, 60, 90, 1440])(
    "no-charge time is zero for %p minutes at every rate",
    (billedMinutes) => {
      for (const rateAtEntry of [
        cents(0),
        cents(1),
        cents(10_000),
        cents(2 ** 31),
      ]) {
        expect(
          timeEntryAmount({ billedMinutes, rateAtEntry, noCharge: true }),
        ).toBe(cents(0));
        expect(
          timeEntryAmount({ billedMinutes, rateAtEntry, noCharge: false }),
        ).toBe(
          prorateHourlyCents({ billedMinutes, hourlyRateCents: rateAtEntry }),
        );
      }
    },
  );
});
