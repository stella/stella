import { panic, Result } from "better-result";

import {
  divideHalfUp,
  formatMinorUnits,
  parseMinorUnits,
} from "@/api/lib/calculators/amounts";
import type {
  CalculatorIssue,
  CalculatorProvision,
} from "@/api/lib/calculators/contract";
import { createCitations } from "@/api/lib/calculators/german-fees/provisions";
import {
  type GermanFeeRefusal,
  invalidInput,
  MAX_VALUE,
  notCovered,
  valueAndDateIssues,
} from "@/api/lib/calculators/german-fees/refusal";
import {
  COURT_FEE_SCHEDULES,
  feeAtValue,
  scheduleOn,
} from "@/api/lib/calculators/german-fees/schedules";

/**
 * Court fees of a German civil claim (GKG) before the local and regional
 * courts: the payment order, the lawsuit and the appeal, each under the fees
 * in force when it was started (§ 71 Abs. 1 GKG).
 */

type CourtFeeStage = "payment-order" | "first-instance" | "appeal";

/** Entries of the fee list (Anlage 1 GKG); rates in tenths. */
const COURT_FEES = {
  "1100": { stage: "payment-order", rate: 5n },
  "1210": { stage: "first-instance", rate: 30n },
  "1211": { stage: "first-instance", rate: 10n },
  "1220": { stage: "appeal", rate: 40n },
  "1221": { stage: "appeal", rate: 10n },
  "1222": { stage: "appeal", rate: 20n },
  "1223": { stage: "appeal", rate: 30n },
} as const satisfies Record<string, { stage: CourtFeeStage; rate: bigint }>;

export type CourtFeeNumber = keyof typeof COURT_FEES;

export type CourtFeesRequest = {
  fees: readonly {
    number: CourtFeeNumber;
    /** The day the claim became pending, or the appeal was filed. */
    startedOn: string;
    /** The value in dispute, without interest and expenses (§ 43 GKG). */
    value: string;
  }[];
};

type CourtFeeLine = {
  number: CourtFeeNumber;
  stage: CourtFeeStage;
  startedOn: string;
  /** The first day of the fee schedule applied. */
  scheduleFrom: string;
  value: string;
  rate: string;
  /** The fee at a rate of 1.0. */
  unitFee: string;
  amount: string;
  /** The payment-order fee already paid that counts towards this one. */
  credit: string;
  due: string;
};

export type CourtFeesAnswer = {
  calculator: "german-court-fees";
  currency: "EUR";
  fees: readonly CourtFeeLine[];
  total: string;
  provisions: readonly CalculatorProvision[];
  assumptions: readonly { code: "value-without-interest-and-expenses" }[];
};

const RATE_SCALE = 10n;

type ReadCourtFee = {
  number: CourtFeeNumber;
  startedOn: string;
  value: bigint;
  schedule: (typeof COURT_FEE_SCHEDULES)[number];
};

const readFees = (
  request: CourtFeesRequest,
): Result<readonly ReadCourtFee[], GermanFeeRefusal> => {
  const issues: CalculatorIssue[] = [];
  if (request.fees.length === 0) {
    issues.push({
      path: "fees",
      code: "missing",
      message: "Name at least one court fee",
    });
  }
  const seen = new Set<CourtFeeStage>();
  for (const [index, { number, value, startedOn }] of request.fees.entries()) {
    const path = `fees[${String(index)}]`;
    const { stage } = COURT_FEES[number];
    if (seen.has(stage)) {
      issues.push({
        path: `${path}.number`,
        code: "duplicate_stage",
        message: `The stage ${stage} has one court fee; this is a second one`,
      });
    }
    seen.add(stage);
    for (const issue of valueAndDateIssues(path, value, {
      field: "startedOn",
      day: startedOn,
    })) {
      issues.push(issue);
    }
  }
  const [first, ...rest] = issues;
  if (first !== undefined) {
    return invalidInput([first, ...rest]);
  }
  const fees: ReadCourtFee[] = [];
  for (const { number, value, startedOn } of request.fees) {
    const schedule = scheduleOn(COURT_FEE_SCHEDULES, startedOn);
    if (schedule === null) {
      return notCovered(COURT_FEE_SCHEDULES[1].from, "A proceeding started");
    }
    const cents = parseMinorUnits(value) ?? panic("Validated value");
    fees.push({
      number,
      startedOn,
      schedule,
      value: cents < MAX_VALUE ? cents : MAX_VALUE,
    });
  }
  return Result.ok(fees);
};

const amountAt = (
  { number, schedule }: ReadCourtFee,
  value: bigint,
): bigint => {
  const amount = divideHalfUp(
    feeAtValue(schedule, value) * COURT_FEES[number].rate,
    RATE_SCALE,
  );
  return number === "1100" && amount < schedule.paymentOrderMinimum
    ? schedule.paymentOrderMinimum
    : amount;
};

export const calculateCourtFees = (
  request: CourtFeesRequest,
): Result<CourtFeesAnswer, GermanFeeRefusal> => {
  const read = readFees(request);
  if (Result.isError(read)) {
    return read;
  }
  const citations = createCitations();
  const order = read.value.find(({ number }) => number === "1100");
  let total = 0n;
  const fees = read.value.map((fee): CourtFeeLine => {
    const { number, startedOn, value, schedule } = fee;
    const { stage, rate } = COURT_FEES[number];
    const amount = amountAt(fee, value);
    citations.cite(
      { act: "GKG", section: "§ 71 Abs. 1", role: "transitional" },
      startedOn,
    );
    citations.cite(
      { act: "GKG", section: "§ 34 Abs. 1", role: "rate" },
      startedOn,
    );
    citations.cite(
      { act: "GKG", section: `Nr. ${number} KV`, role: "fee" },
      startedOn,
    );
    let credit = 0n;
    if (stage === "first-instance" && order !== undefined) {
      // The payment-order fee counts at the value that went on to the lawsuit.
      const credited = amountAt(
        order,
        order.value < value ? order.value : value,
      );
      credit = credited < amount ? credited : amount;
      citations.cite(
        { act: "GKG", section: "Anm. 1 zu Nr. 1210 KV", role: "credit" },
        startedOn,
      );
    }
    total += amount - credit;
    return {
      number,
      stage,
      startedOn,
      scheduleFrom: schedule.from,
      value: formatMinorUnits(value),
      rate: `${String(rate / RATE_SCALE)}.${String(rate % RATE_SCALE)}`,
      unitFee: formatMinorUnits(feeAtValue(schedule, value)),
      amount: formatMinorUnits(amount),
      credit: formatMinorUnits(credit),
      due: formatMinorUnits(amount - credit),
    };
  });
  return Result.ok({
    calculator: "german-court-fees",
    currency: "EUR",
    fees,
    total: formatMinorUnits(total),
    provisions: citations.all(),
    assumptions: [{ code: "value-without-interest-and-expenses" }],
  });
};
