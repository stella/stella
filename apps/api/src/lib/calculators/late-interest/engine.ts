import { panic, Result } from "better-result";

import { Temporal } from "@stll/time";

import {
  divideHalfUp,
  formatMinorUnits,
  parseMinorUnits,
  plainDate,
} from "@/api/lib/calculators/amounts";
import type {
  CalculatorIssue,
  CalculatorProvision,
  CalculatorSource,
} from "@/api/lib/calculators/contract";
import type {
  InterestOptionRule,
  LateInterestJurisdiction,
  LateInterestRegime,
  LateInterestRelationship,
  PaymentOrder,
  ProvisionSpec,
} from "@/api/lib/calculators/late-interest/rules";
import { LATE_INTEREST_REGIMES } from "@/api/lib/calculators/late-interest/rules";
import {
  halfYearEnd,
  halfYearStart,
} from "@/api/lib/reference-rates/half-year";
import { trimTrailingZeros } from "@/api/lib/reference-rates/parse";
import {
  REFERENCE_RATE_SERIES,
  type ReferenceRateSeriesId,
} from "@/api/lib/reference-rates/series";
import type { ReferenceRateHistory } from "@/api/lib/reference-rates/store";

/**
 * Statutory late-payment interest, computed exactly: amounts are integer
 * minor units, rates integer ten-thousandths of a percent. The running total
 * is kept exact and rounded half up to the minor unit; each period shows its
 * share of that rounded total, so the periods always add up to the total and
 * splitting a period (at a payment day) never changes what is owed.
 *
 * Interest accrues on the unpaid principal for every calendar day from the
 * day after the due date through the end date, at the annual rate divided by
 * 365, or in Germany by the days of the calendar year. A partial payment on a day counts after that day's interest and is
 * applied in the order the governing provision sets.
 */

export type LateInterestRequest = {
  jurisdiction: LateInterestJurisdiction;
  relationship: LateInterestRelationship;
  /** ISO 4217 code of the debt; interest is owed in the same currency. */
  currency: string;
  /** The unpaid principal on the due date, as a decimal (`12500.50`). */
  principal: string;
  /** The last day the debt could be paid without default (ISO date). */
  dueDate: string;
  /** The day the remaining debt was paid, or the day to calculate to. */
  endDate: string;
  payments: readonly { date: string; amount: string }[];
  /**
   * The creditor's recoverable legal expenses, by the day each arose; Germany
   * only. A payment settles those that arose by its day before interest.
   */
  expenses?: readonly { date: string; amount: string }[];
};

const LATE_INTEREST_ASSUMPTION_CODES = [
  "no-agreed-rate",
  "creditor-performed",
  "obligation-arose-on-or-after",
  "due-date-as-given",
  "day-count-actual-365",
  "day-count-calendar-year",
  "payments-not-designated",
  "not-minor-child-maintenance",
  "payment-for-goods-or-services",
  "not-consumer-loan",
  "no-costs-owed",
  "expenses-recoverable",
  "expenses-without-interest",
  "lump-sum-credited-on-legal-expenses",
] as const;

type LateInterestAssumption =
  | {
      code: Exclude<
        (typeof LATE_INTEREST_ASSUMPTION_CODES)[number],
        "obligation-arose-on-or-after"
      >;
    }
  | { code: "obligation-arose-on-or-after"; date: string };

type LateInterestPeriod = {
  /** First and last day of the period, both counted. */
  from: string;
  to: string;
  days: number;
  principal: string;
  /** The day whose reference rate set this period's rate. */
  referenceDate: string;
  referenceRatePercent: string;
  marginPercent: string;
  ratePercent: string;
  interest: string;
};

type LateInterestPaymentApplication = {
  date: string;
  amount: string;
  toExpenses: string;
  toInterest: string;
  toPrincipal: string;
  order: PaymentOrder;
};

type LateInterestOption = {
  id: InterestOptionRule["id"];
  periods: readonly LateInterestPeriod[];
  payments: readonly LateInterestPaymentApplication[];
  totals: {
    interestAccrued: string;
    interestPaid: string;
    interestOutstanding: string;
    principalOutstanding: string;
    expensesOutstanding: string;
  };
  provisions: readonly CalculatorProvision[];
};

export type LateInterestAnswer = {
  calculator: "late-payment-interest";
  jurisdiction: LateInterestJurisdiction;
  relationship: LateInterestRelationship;
  currency: string;
  principal: string;
  dueDate: string;
  /** The first day of default: the day after the due date. */
  defaultStart: string;
  endDate: string;
  /** One option where the law sets the rate; two where the creditor chooses. */
  options: readonly [LateInterestOption, ...LateInterestOption[]];
  /**
   * The fixed sum owed for the default beside interest, in no total here;
   * null where this calculator applies none.
   */
  lumpSum: { amount: string; provision: CalculatorProvision } | null;
  sources: readonly CalculatorSource[];
  assumptions: readonly LateInterestAssumption[];
};

export type LateInterestRefusal =
  | {
      code: "invalid_input";
      message: string;
      hint: string;
      issues: readonly [CalculatorIssue, ...CalculatorIssue[]];
    }
  | {
      code: "regime_not_covered";
      message: string;
      hint: string;
      coveredFrom: string;
    }
  | {
      code: "rate_unavailable";
      message: string;
      hint: string;
      series: ReferenceRateSeriesId;
      referenceDate: string;
      /** The last day the stored history covers, or null before any refresh. */
      coveredThrough: string | null;
    };

export type LateInterestRates = Readonly<
  Partial<Record<ReferenceRateSeriesId, ReferenceRateHistory | null>>
>;

// Bounds that keep every input a plausible debt and every product exact in a
// bigint: a century of default, a trillion in principal, 500 payments
// and as many expenses.
const LATE_INTEREST_LIMITS = {
  maxDays: 36_600,
  maxPrincipalMinor: 100_000_000_000_000n,
  maxEntries: 500,
} as const;

const PERCENT_SCALE = 10_000n;

/** A canonical percentage as integer ten-thousandths of a percent. */
const percentScaled = (text: string): bigint => {
  const match = /^(?<sign>-?)(?<whole>\d+)(?:\.(?<fraction>\d{1,4}))?$/u.exec(
    text,
  );
  const groups =
    match?.groups ?? panic(`Rate ${text} is not a canonical percentage`);
  const magnitude =
    BigInt(groups["whole"] ?? "0") * PERCENT_SCALE +
    BigInt((groups["fraction"] ?? "").padEnd(4, "0"));
  return groups["sign"] === "-" ? -magnitude : magnitude;
};

const formatPercent = (scaled: bigint): string => {
  const sign = scaled < 0n ? "-" : "";
  const magnitude = scaled < 0n ? -scaled : scaled;
  const fraction = trimTrailingZeros(
    String(magnitude % PERCENT_SCALE).padStart(4, "0"),
  );
  const whole = String(magnitude / PERCENT_SCALE);
  return `${sign}${fraction === "" ? whole : `${whole}.${fraction}`}`;
};

/** Every period's exact interest shares this denominator, leap year or not. */
const INTEREST_DENOMINATOR = 100n * PERCENT_SCALE * 365n * 366n;

/**
 * The days a year's rate is spread over, on `day`. Where the calendar year
 * counts, a new rate each half-year keeps every period within one year.
 */
const daysInRateYear = (
  basis: LateInterestRegime["yearBasis"],
  day: Temporal.PlainDate,
): 365 | 366 => (basis === "calendar-year" && day.inLeapYear ? 366 : 365);

/**
 * Exact interest on `principal` minor units for `days` days at `rate`
 * (scaled), as a numerator over `INTEREST_DENOMINATOR`.
 */
const exactInterest = (
  principal: bigint,
  rate: bigint,
  { days, yearDays }: { days: number; yearDays: 365 | 366 },
): bigint => {
  if (rate < 0n) {
    return panic("Statutory late-payment rates are never negative");
  }
  return principal * rate * BigInt(days) * (yearDays === 366 ? 365n : 366n);
};

/** Interest rounded half up to the minor unit. */
export const roundedInterest = (exact: bigint): bigint =>
  divideHalfUp(exact, INTEREST_DENOMINATOR);

const daysBetween = (
  start: Temporal.PlainDate,
  end: Temporal.PlainDate,
): number => start.until(end, { largestUnit: "day" }).days;

type DatedAmount = { date: Temporal.PlainDate; amount: bigint; index: number };

type ValidRequest = {
  principal: bigint;
  dueDate: Temporal.PlainDate;
  endDate: Temporal.PlainDate;
  /** Sorted by day; `index` is the payment's position in the request. */
  payments: readonly DatedAmount[];
  expenses: readonly DatedAmount[];
};

const INVALID_INPUT_HINT =
  "Correct the listed fields and calculate again; amounts are decimals with at most two decimals, dates are YYYY-MM-DD.";

const invalid = (
  issues: readonly [CalculatorIssue, ...CalculatorIssue[]],
): Result<never, LateInterestRefusal> =>
  Result.err({
    code: "invalid_input",
    message: "Some input cannot be calculated with",
    hint: INVALID_INPUT_HINT,
    issues,
  });

/** Reads payments or expenses, adding what is wrong with them to `issues`. */
const readDatedAmounts = (
  entries: readonly { date: string; amount: string }[],
  {
    dueDate,
    endDate,
    issues,
    path,
    outside,
    unusable,
  }: {
    dueDate: Temporal.PlainDate | null;
    endDate: Temporal.PlainDate | null;
    issues: CalculatorIssue[];
    path: "payments" | "expenses";
    outside: string;
    unusable: string;
  },
): readonly DatedAmount[] => {
  if (entries.length > LATE_INTEREST_LIMITS.maxEntries) {
    issues.push({
      path,
      code: "too_many",
      message: `At most ${String(LATE_INTEREST_LIMITS.maxEntries)} ${path} are calculated`,
    });
  }
  const read: DatedAmount[] = [];
  for (const [index, entry] of entries.entries()) {
    const date = plainDate(entry.date);
    const amount = parseMinorUnits(entry.amount);
    if (date === null) {
      issues.push({
        path: `${path}[${String(index)}].date`,
        code: "invalid_date",
        message: "Use a calendar date as YYYY-MM-DD",
      });
    } else if (
      dueDate !== null &&
      endDate !== null &&
      (Temporal.PlainDate.compare(date, dueDate) <= 0 ||
        Temporal.PlainDate.compare(date, endDate) > 0)
    ) {
      issues.push({
        path: `${path}[${String(index)}].date`,
        code: "outside_default",
        message: outside,
      });
    }
    if (amount === null || amount <= 0n) {
      issues.push({
        path: `${path}[${String(index)}].amount`,
        code: "invalid_amount",
        message: unusable,
      });
    }
    if (date !== null && amount !== null) {
      read.push({ date, amount, index });
    }
  }
  return read;
};

const validate = (
  request: LateInterestRequest,
): Result<ValidRequest, LateInterestRefusal> => {
  const issues: CalculatorIssue[] = [];
  if (!/^[A-Z]{3}$/u.test(request.currency)) {
    issues.push({
      path: "currency",
      code: "invalid_currency",
      message: "Use a three-letter ISO 4217 code such as CZK or EUR",
    });
  }
  const principal = parseMinorUnits(request.principal);
  if (
    principal === null ||
    principal <= 0n ||
    principal > LATE_INTEREST_LIMITS.maxPrincipalMinor
  ) {
    issues.push({
      path: "principal",
      code: "invalid_amount",
      message:
        "The principal must be a positive decimal with at most two decimals",
    });
  }
  const dueDate = plainDate(request.dueDate);
  const endDate = plainDate(request.endDate);
  if (dueDate === null) {
    issues.push({
      path: "dueDate",
      code: "invalid_date",
      message: "Use a calendar date as YYYY-MM-DD",
    });
  }
  if (endDate === null) {
    issues.push({
      path: "endDate",
      code: "invalid_date",
      message: "Use a calendar date as YYYY-MM-DD",
    });
  }
  if (dueDate !== null && endDate !== null) {
    const days = daysBetween(dueDate, endDate);
    if (days < 1) {
      issues.push({
        path: "endDate",
        code: "not_in_default",
        message:
          "The end date must be after the due date: no day of default lies between them",
      });
    } else if (days > LATE_INTEREST_LIMITS.maxDays) {
      issues.push({
        path: "endDate",
        code: "too_long",
        message: `A default longer than ${String(LATE_INTEREST_LIMITS.maxDays)} days is not calculated`,
      });
    }
  }
  const window = { dueDate, endDate, issues };
  const payments = readDatedAmounts(request.payments, {
    ...window,
    path: "payments",
    outside:
      "A partial payment must fall after the due date and on or before the end date; reduce the principal for one made earlier",
    unusable: "A payment must be a positive decimal with at most two decimals",
  });
  const requestedExpenses = request.expenses ?? [];
  if (requestedExpenses.length > 0 && request.jurisdiction !== "DE") {
    issues.push({
      path: "expenses",
      code: "not_supported",
      message: "Legal expenses are calculated for Germany only",
    });
  }
  const expenses = readDatedAmounts(requestedExpenses, {
    ...window,
    path: "expenses",
    outside:
      "An expense must arise after the due date and on or before the end date",
    unusable: "An expense must be a positive decimal with at most two decimals",
  });
  const [first, ...rest] = issues;
  if (first !== undefined) {
    return invalid([first, ...rest]);
  }
  return Result.ok({
    expenses,
    principal: principal ?? panic("Validated principal"),
    dueDate: dueDate ?? panic("Validated due date"),
    endDate: endDate ?? panic("Validated end date"),
    // Same-day payments keep their input order.
    payments: payments.toSorted((a, b) =>
      Temporal.PlainDate.compare(a.date, b.date),
    ),
  });
};

const provision = (
  spec: ProvisionSpec,
  appliedOn: string,
): CalculatorProvision => ({
  ...spec,
  appliedOn,
});

type RateLookup = Result<
  { referenceRate: bigint },
  Extract<LateInterestRefusal, { code: "rate_unavailable" }>
>;

const RATE_UNAVAILABLE_HINT = {
  noHistory:
    "The official rate history has not been stored yet; it is read from the publisher every few hours, so calculate again later.",
  afterCoverage:
    "The stored rate history ends before this day; it is read from the publisher every few hours, so calculate again later, or calculate to an earlier end date.",
  beforeHistory:
    "The publisher's rate history starts after this day; this default cannot be calculated from official data.",
} as const;

const lookupRate = (
  history: ReferenceRateHistory | null | undefined,
  series: ReferenceRateSeriesId,
  referenceDate: string,
): RateLookup => {
  const unavailable = (
    hint: string,
    coveredThrough: string | null,
  ): RateLookup =>
    Result.err({
      code: "rate_unavailable",
      message: `The ${REFERENCE_RATE_SERIES[series].name} (${REFERENCE_RATE_SERIES[series].publisher}) for ${referenceDate} is not in the stored history`,
      hint,
      series,
      referenceDate,
      coveredThrough,
    });
  if (history === null || history === undefined) {
    return unavailable(RATE_UNAVAILABLE_HINT.noHistory, null);
  }
  if (referenceDate > history.coveredThrough) {
    return unavailable(
      RATE_UNAVAILABLE_HINT.afterCoverage,
      history.coveredThrough,
    );
  }
  const change = history.changes.findLast(
    ({ effectiveFrom }) => effectiveFrom <= referenceDate,
  );
  if (change === undefined) {
    return unavailable(
      RATE_UNAVAILABLE_HINT.beforeHistory,
      history.coveredThrough,
    );
  }
  return Result.ok({ referenceRate: percentScaled(change.ratePercent) });
};

const referenceDateFor = (
  rule: InterestOptionRule,
  defaultStart: Temporal.PlainDate,
  periodStart: Temporal.PlainDate,
): Temporal.PlainDate => {
  switch (rule.basis) {
    case "half-year-of-default-start":
      return halfYearStart(defaultStart);
    case "default-start":
      return defaultStart;
    case "each-half-year":
      return halfYearStart(periodStart);
    default:
      rule.basis satisfies never;
      return panic("Unknown rate basis");
  }
};

/** Every day a period ends on: payment days, half-year ends, the end date. */
const periodEnds = (
  rule: InterestOptionRule,
  request: ValidRequest,
): readonly Temporal.PlainDate[] => {
  const ends = new Map<string, Temporal.PlainDate>();
  const add = (date: Temporal.PlainDate) => ends.set(date.toString(), date);
  for (const payment of request.payments) {
    add(payment.date);
  }
  if (rule.basis === "each-half-year") {
    let end = halfYearEnd(request.dueDate.add({ days: 1 }));
    while (Temporal.PlainDate.compare(end, request.endDate) < 0) {
      add(end);
      end = halfYearEnd(end.add({ days: 1 }));
    }
  }
  add(request.endDate);
  return [...ends.values()].toSorted((left, right) =>
    Temporal.PlainDate.compare(left, right),
  );
};

const calculateOption = (
  rule: InterestOptionRule,
  regime: LateInterestRegime,
  request: ValidRequest,
  rates: LateInterestRates,
): Result<
  LateInterestOption,
  Extract<LateInterestRefusal, { code: "rate_unavailable" | "invalid_input" }>
> => {
  const defaultStart = request.dueDate.add({ days: 1 });
  const margin = percentScaled(rule.marginPercent);
  const periods: LateInterestPeriod[] = [];
  const applications: LateInterestPaymentApplication[] = [];
  const provisions = new Map<string, CalculatorProvision>();
  const cite = (spec: ProvisionSpec, appliedOn: string) =>
    provisions.set(`${spec.citation}@${appliedOn}`, provision(spec, appliedOn));
  for (const spec of [...regime.entitlement, ...rule.provisions]) {
    cite(spec, defaultStart.toString());
  }
  let principal = request.principal;
  let exactAccrued = 0n;
  let accrued = 0n;
  let interestPaid = 0n;
  let expensesPaid = 0n;
  const expensesArisen = (day: Temporal.PlainDate): bigint => {
    let arisen = 0n;
    for (const { date, amount } of request.expenses) {
      if (Temporal.PlainDate.compare(date, day) <= 0) {
        arisen += amount;
      }
    }
    return arisen;
  };
  let previousEnd = request.dueDate;
  let paymentIndex = 0;
  for (const end of periodEnds(rule, request)) {
    const start = previousEnd.add({ days: 1 });
    const days = daysBetween(previousEnd, end);
    if (principal > 0n && days > 0) {
      const referenceDate = referenceDateFor(rule, defaultStart, start);
      const looked = lookupRate(
        rates[rule.series],
        rule.series,
        referenceDate.toString(),
      );
      if (Result.isError(looked)) {
        return looked;
      }
      const rate = looked.value.referenceRate + margin;
      exactAccrued += exactInterest(principal, rate, {
        days,
        yearDays: daysInRateYear(regime.yearBasis, start),
      });
      const roundedTotal = roundedInterest(exactAccrued);
      const interest = roundedTotal - accrued;
      accrued = roundedTotal;
      periods.push({
        from: start.toString(),
        to: end.toString(),
        days,
        principal: formatMinorUnits(principal),
        referenceDate: referenceDate.toString(),
        referenceRatePercent: formatPercent(looked.value.referenceRate),
        marginPercent: formatPercent(margin),
        ratePercent: formatPercent(rate),
        interest: formatMinorUnits(interest),
      });
    }
    previousEnd = end;
    while (
      paymentIndex < request.payments.length &&
      Temporal.PlainDate.compare(
        request.payments[paymentIndex]?.date ?? panic("Payment index"),
        end,
      ) === 0
    ) {
      const payment =
        request.payments[paymentIndex] ?? panic("Payment index in range");
      const date = payment.date.toString();
      const { order, provision: allocation } = regime.paymentOrder(date);
      cite(allocation, date);
      const outstandingInterest = accrued - interestPaid;
      const take = (available: bigint, remaining: bigint) =>
        available < remaining ? available : remaining;
      const outstandingExpenses = expensesArisen(payment.date) - expensesPaid;
      const toExpenses = take(outstandingExpenses, payment.amount);
      const toDebt = payment.amount - toExpenses;
      const toInterest =
        order === "interest-first"
          ? take(outstandingInterest, toDebt)
          : take(outstandingInterest, toDebt - take(principal, toDebt));
      const toPrincipal = take(principal, toDebt - toInterest);
      if (toInterest + toPrincipal < toDebt) {
        return Result.err({
          code: "invalid_input",
          message: "A payment exceeds what was owed on its day",
          hint: "Lower the payment to what was owed on that day, or leave it out; anything above the debt is not interest.",
          issues: [
            {
              path: `payments[${String(payment.index)}].amount`,
              code: "exceeds_debt",
              message: `On ${date} at most ${formatMinorUnits(principal + outstandingInterest + outstandingExpenses)} was owed`,
            },
          ],
        });
      }
      expensesPaid += toExpenses;
      interestPaid += toInterest;
      principal -= toPrincipal;
      applications.push({
        date,
        amount: formatMinorUnits(payment.amount),
        toExpenses: formatMinorUnits(toExpenses),
        toInterest: formatMinorUnits(toInterest),
        toPrincipal: formatMinorUnits(toPrincipal),
        order,
      });
      paymentIndex += 1;
    }
  }
  return Result.ok({
    id: rule.id,
    periods,
    payments: applications,
    totals: {
      interestAccrued: formatMinorUnits(accrued),
      interestPaid: formatMinorUnits(interestPaid),
      interestOutstanding: formatMinorUnits(accrued - interestPaid),
      principalOutstanding: formatMinorUnits(principal),
      expensesOutstanding: formatMinorUnits(
        expensesArisen(request.endDate) - expensesPaid,
      ),
    },
    provisions: [...provisions.values()],
  });
};

/** The series a request reads, so the caller loads only those. */
const lateInterestSeries = (
  request: Pick<LateInterestRequest, "jurisdiction" | "relationship">,
): readonly ReferenceRateSeriesId[] => [
  ...new Set(
    LATE_INTEREST_REGIMES[request.jurisdiction][
      request.relationship
    ].options.map(({ series }) => series),
  ),
];

const lumpSumFor = (
  jurisdiction: LateInterestJurisdiction,
  relationship: LateInterestRelationship,
  currency: string,
): LateInterestRegime["lumpSum"] => {
  const { lumpSum } = LATE_INTEREST_REGIMES[jurisdiction][relationship];
  return lumpSum?.currency === currency ? lumpSum : null;
};

const germanAssumptions = ({
  relationship,
  currency,
  payments,
  expenses = [],
}: LateInterestRequest): readonly LateInterestAssumption[] => [
  // § 288 Abs. 2 BGB: nine points only on an Entgeltforderung.
  ...(relationship === "commercial"
    ? [{ code: "payment-for-goods-or-services" } as const]
    : []),
  // § 497 BGB: a consumer loan has its own payment order, and one secured on
  // land its own rate.
  ...(relationship === "consumer"
    ? [{ code: "not-consumer-loan" } as const]
    : []),
  // § 367 Abs. 1 BGB: a payment settles costs before interest.
  ...(payments.length > 0 && expenses.length === 0
    ? [{ code: "no-costs-owed" } as const]
    : []),
  ...(expenses.length > 0
    ? ([
        { code: "expenses-recoverable" },
        { code: "expenses-without-interest" },
      ] as const)
    : []),
  // § 288 Abs. 5 Satz 3 BGB: the lump sum counts towards those expenses.
  ...(lumpSumFor("DE", relationship, currency) === null
    ? []
    : [{ code: "lump-sum-credited-on-legal-expenses" } as const]),
];

const assumptionsFor = (
  request: LateInterestRequest,
  regime: LateInterestRegime,
): readonly LateInterestAssumption[] => [
  { code: "no-agreed-rate" },
  { code: "creditor-performed" },
  { code: "obligation-arose-on-or-after", date: regime.obligationFrom },
  { code: "due-date-as-given" },
  {
    code:
      regime.yearBasis === "calendar-year"
        ? "day-count-calendar-year"
        : "day-count-actual-365",
  },
  ...(request.payments.length > 0
    ? [{ code: "payments-not-designated" } as const]
    : []),
  ...(request.jurisdiction === "CZ"
    ? [{ code: "not-minor-child-maintenance" } as const]
    : []),
  ...(request.jurisdiction === "DE" ? germanAssumptions(request) : []),
];

export const calculateLateInterest = (
  request: LateInterestRequest,
  rates: LateInterestRates,
): Result<LateInterestAnswer, LateInterestRefusal> => {
  const validated = validate(request);
  if (Result.isError(validated)) {
    return validated;
  }
  const valid = validated.value;
  const regime =
    LATE_INTEREST_REGIMES[request.jurisdiction][request.relationship];
  const defaultStart = valid.dueDate.add({ days: 1 });
  if (defaultStart.toString() < regime.coveredFrom) {
    return Result.err({
      code: "regime_not_covered",
      message: `Defaults that began before ${regime.coveredFrom} fall under earlier rules this calculator does not apply`,
      hint: "Calculate a default that began on or after that day, or apply the earlier rules by hand.",
      coveredFrom: regime.coveredFrom,
    });
  }
  const options: LateInterestOption[] = [];
  for (const rule of regime.options) {
    const option = calculateOption(rule, regime, valid, rates);
    if (Result.isError(option)) {
      return option;
    }
    options.push(option.value);
  }
  const lumpSum = lumpSumFor(
    request.jurisdiction,
    request.relationship,
    request.currency,
  );
  const [first, ...rest] = options;
  const sources = lateInterestSeries(request).flatMap((series) => {
    const history = rates[series];
    return history === null || history === undefined
      ? []
      : [
          {
            id: series,
            publisher: REFERENCE_RATE_SERIES[series].publisher,
            name: REFERENCE_RATE_SERIES[series].name,
            sourceUrl: history.sourceUrl,
            fetchedAt: history.fetchedAt,
            coveredThrough: history.coveredThrough,
          },
        ];
  });
  return Result.ok({
    calculator: "late-payment-interest",
    jurisdiction: request.jurisdiction,
    relationship: request.relationship,
    currency: request.currency,
    principal: formatMinorUnits(valid.principal),
    dueDate: valid.dueDate.toString(),
    defaultStart: defaultStart.toString(),
    endDate: valid.endDate.toString(),
    options: [first ?? panic("A regime has at least one option"), ...rest],
    lumpSum:
      lumpSum === null
        ? null
        : {
            amount: lumpSum.amount,
            provision: provision(lumpSum.provision, defaultStart.toString()),
          },
    sources,
    assumptions: assumptionsFor(request, regime),
  });
};
