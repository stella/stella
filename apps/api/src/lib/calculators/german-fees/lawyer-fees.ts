import { panic, Result } from "better-result";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";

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
  invalidFeeInput,
  MAX_VALUE,
  notCovered,
  valueAndDateIssues,
} from "@/api/lib/calculators/german-fees/refusal";
import {
  feeAtValue,
  type FeeSchedule,
  LAWYER_FEE_SCHEDULES,
  scheduleOn,
} from "@/api/lib/calculators/german-fees/schedules";

/**
 * Statutory lawyer fees in a German civil claim (RVG), from the first letter
 * to enforcement. Each stage is its own matter (§ 17 RVG): its own fees,
 * expenses and VAT, under the fees in force when its mandate was given
 * (§ 60 RVG). An earlier stage's fee is credited on the next one.
 *
 * Amounts are integer cents and rates integer thousandths; every fee rounds
 * half up to the cent (§ 2 Abs. 2 RVG).
 */

const LAWYER_FEE_STAGES = [
  "pre-litigation",
  "payment-order",
  "first-instance",
  "appeal",
  "enforcement",
] as const;
type LawyerFeeStage = (typeof LAWYER_FEE_STAGES)[number];

type FeeRule = {
  stage: readonly LawyerFeeStage[];
  /** A stage earns one fee of each kind; `main` is the one credits apply to. */
  kind: "main" | "default-order" | "hearing" | "settlement";
  /** In thousandths; a range is set by the lawyer (§ 14 RVG). */
  rate: number | { min: number; max: number };
};

/** The entries of the fee list (Anlage 1 RVG) this calculator applies. */
const FEE_RULES = {
  "2300": {
    stage: ["pre-litigation"],
    kind: "main",
    rate: { min: 500, max: 2500 },
  },
  "2301": { stage: ["pre-litigation"], kind: "main", rate: 300 },
  "1000": { stage: ["pre-litigation"], kind: "settlement", rate: 1500 },
  "3305": { stage: ["payment-order"], kind: "main", rate: 1000 },
  "3306": { stage: ["payment-order"], kind: "main", rate: 500 },
  "3307": { stage: ["payment-order"], kind: "main", rate: 500 },
  "3308": { stage: ["payment-order"], kind: "default-order", rate: 500 },
  "3100": { stage: ["first-instance"], kind: "main", rate: 1300 },
  "3101": { stage: ["first-instance"], kind: "main", rate: 800 },
  "3104": { stage: ["first-instance"], kind: "hearing", rate: 1200 },
  "3105": { stage: ["first-instance"], kind: "hearing", rate: 500 },
  "1003": {
    stage: ["payment-order", "first-instance"],
    kind: "settlement",
    rate: 1000,
  },
  "3200": { stage: ["appeal"], kind: "main", rate: 1600 },
  "3201": { stage: ["appeal"], kind: "main", rate: 1100 },
  "3202": { stage: ["appeal"], kind: "hearing", rate: 1200 },
  "3203": { stage: ["appeal"], kind: "hearing", rate: 500 },
  "1004": { stage: ["appeal"], kind: "settlement", rate: 1300 },
  "3309": { stage: ["enforcement"], kind: "main", rate: 300 },
  "3310": { stage: ["enforcement"], kind: "hearing", rate: 300 },
} as const satisfies Record<string, FeeRule>;

type LawyerFeeNumber = keyof typeof FEE_RULES;

export type LawyerFeeStageInput = {
  stage: LawyerFeeStage;
  /** The day the unconditional mandate for this stage was given. */
  mandateDate: string;
  /** The value of the claim in this stage, as a decimal. */
  value: string;
  /** How many clients the lawyer represents in the same claim. */
  clients: number;
  /**
   * `undisputed-collection`: collecting a claim the debtor does not dispute,
   * which has its own limits (Anm. 2 to Nr. 2300 VV RVG).
   */
  claim: "ordinary" | "undisputed-collection";
  fees: readonly {
    number: LawyerFeeNumber;
    /** The rate the lawyer sets, for Nr. 2300 only: `1.3`. */
    rate?: string;
  }[];
};

export type LawyerFeesRequest = {
  stages: readonly LawyerFeeStageInput[];
  vat: "charged" | "not-charged";
};

type LawyerFeeAssumption = {
  code:
    | "same-claim-in-every-stage"
    | "credited-within-two-calendar-years"
    | "expenses-as-flat-rate"
    | "extensive-or-difficult-work"
    | "default-order-unopposed"
    | "settlement-of-a-dispute"
    | "enforcement-value-includes-interest-and-expenses";
};

type LawyerFeeLine = {
  number: LawyerFeeNumber;
  /** The rate applied, with the increase for further clients. */
  rate: string;
  /** The fee at a rate of 1.0 for the stage's value. */
  unitFee: string;
  amount: string;
};

type LawyerFeeStageAnswer = {
  stage: LawyerFeeStage;
  mandateDate: string;
  /** The first day of the fee schedule applied. */
  scheduleFrom: string;
  /** The value fees were read at: the claim's, up to EUR 30 million. */
  value: string;
  fees: readonly LawyerFeeLine[];
  /** The earlier stage's fee credited here; the earlier stage keeps it whole. */
  credit: { from: LawyerFeeStage; amount: string } | null;
  expenses: string;
  net: string;
  vat: string;
  gross: string;
};

export type LawyerFeesAnswer = {
  calculator: "german-lawyer-fees";
  currency: "EUR";
  stages: readonly LawyerFeeStageAnswer[];
  totals: { net: string; vat: string; gross: string };
  provisions: readonly CalculatorProvision[];
  assumptions: readonly LawyerFeeAssumption[];
};

const RATE_SCALE = 1000n;
const MINIMUM_FEE = 1500n;
const INCREASE_PER_CLIENT = 300;
const MAX_CLIENT_INCREASE = 2000;
const MAX_CLIENTS = 1000;
/** Above this rate Nr. 2300 needs extensive or difficult work (Anm. 1). */
const ORDINARY_BUSINESS_RATE = 1300;
/** § 13 Abs. 2 RVG and Anm. 2 to Nr. 2300 VV RVG, as worded since this day. */
const COLLECTION = {
  from: "2025-06-01",
  smallClaimUpTo: 5000n,
  smallClaimFee: 3150n,
  ordinaryRate: 900,
  maxRate: 1300,
} as const;
/** Vorbem. 3 Abs. 4 VV RVG: half the business fee, at most a 0.75 rate. */
const MAX_HALVED_RATE = 1500;
const MAX_CREDIT_RATE = 750n;
const EXPENSES_PERCENT = 20n;
const MAX_EXPENSES = 2000n;
const VAT_PERCENT = 19n;

const parseRate = (text: string): number | null => {
  const groups = /^(?<whole>\d)(?:\.(?<fraction>\d{1,2}))?$/u.exec(
    text,
  )?.groups;
  const thousandths = `${groups?.["whole"] ?? ""}${(groups?.["fraction"] ?? "").padEnd(3, "0")}`;
  return groups === undefined
    ? null
    : parseIntegerToken(thousandths, { sign: "unsigned" }).unwrapOr(null);
};

const formatRate = (rate: number): string => {
  const fraction = String(rate % 1000)
    .padStart(3, "0")
    .replace(/0{1,2}$/u, "");
  return `${String(Math.trunc(rate / 1000))}.${fraction}`;
};

const feeRule = (number: LawyerFeeNumber): FeeRule => FEE_RULES[number];

type ReadFee = { number: LawyerFeeNumber; kind: FeeRule["kind"]; rate: number };

type ReadStage = Pick<
  LawyerFeeStageInput,
  "stage" | "mandateDate" | "claim"
> & {
  schedule: FeeSchedule;
  value: bigint;
  clients: number;
  main: ReadFee;
  fees: readonly ReadFee[];
};

const readFee = (
  path: string,
  stage: LawyerFeeStageInput,
  { number, rate }: LawyerFeeStageInput["fees"][number],
): Result<ReadFee, CalculatorIssue> => {
  const rule = feeRule(number);
  if (!rule.stage.includes(stage.stage)) {
    return Result.err({
      path: `${path}.number`,
      code: "wrong_stage",
      message: `Nr. ${number} VV RVG is not earned in the stage ${stage.stage}`,
    });
  }
  // Settling a claim nobody disputes is a payment agreement: Nr. 1000 has a
  // lower rate for it and § 31b RVG a lower value, neither applied here.
  if (rule.kind === "settlement" && stage.claim === "undisputed-collection") {
    return Result.err({
      path: `${path}.number`,
      code: "payment_agreement_not_covered",
      message:
        "The fee for a payment agreement on an undisputed claim is not calculated",
    });
  }
  if (typeof rule.rate === "number") {
    return rate === undefined
      ? Result.ok({ number, kind: rule.kind, rate: rule.rate })
      : Result.err({
          path: `${path}.rate`,
          code: "fixed_rate",
          message: `Nr. ${number} VV RVG has the fixed rate ${formatRate(rule.rate)}; leave the rate out`,
        });
  }
  const { min } = rule.rate;
  const max =
    stage.claim === "undisputed-collection"
      ? COLLECTION.maxRate
      : rule.rate.max;
  const chosen = rate === undefined ? null : parseRate(rate);
  return chosen === null || chosen < min || chosen > max
    ? Result.err({
        path: `${path}.rate`,
        code: "invalid_rate",
        message: `Set a rate from ${formatRate(min)} to ${formatRate(max)} for Nr. ${number} VV RVG`,
      })
    : Result.ok({ number, kind: rule.kind, rate: chosen });
};

const readStage = (
  input: LawyerFeeStageInput,
  index: number,
): Result<ReadStage, readonly CalculatorIssue[] | GermanFeeRefusal> => {
  const path = `stages[${String(index)}]`;
  const issues = valueAndDateIssues(path, input.value, {
    field: "mandateDate",
    day: input.mandateDate,
  });
  if (
    !Number.isInteger(input.clients) ||
    input.clients < 1 ||
    input.clients > MAX_CLIENTS
  ) {
    issues.push({
      path: `${path}.clients`,
      code: "invalid_count",
      message: `Use a whole number of clients from 1 to ${String(MAX_CLIENTS)}`,
    });
  }
  if (
    input.claim === "undisputed-collection" &&
    input.stage !== "pre-litigation"
  ) {
    issues.push({
      path: `${path}.claim`,
      code: "wrong_stage",
      message: "Collection limits apply to the pre-litigation stage only",
    });
  }
  const fees: ReadFee[] = [];
  for (const [position, fee] of input.fees.entries()) {
    const feePath = `${path}.fees[${String(position)}]`;
    const read = readFee(feePath, input, fee);
    if (Result.isError(read)) {
      issues.push(read.error);
    } else if (fees.some(({ kind }) => kind === read.value.kind)) {
      issues.push({
        path: `${feePath}.number`,
        code: "duplicate_fee",
        message: `A stage earns one fee of this kind; Nr. ${fee.number} VV RVG repeats it`,
      });
    } else {
      fees.push(read.value);
    }
  }
  const main = fees.find(({ kind }) => kind === "main");
  if (main === undefined && issues.length === 0) {
    issues.push({
      path: `${path}.fees`,
      code: "missing_main_fee",
      message: "Name the fee for conducting this stage, such as Nr. 3100",
    });
  }
  if (issues.length > 0) {
    return Result.err(issues);
  }
  const coveredFrom =
    input.claim === "undisputed-collection"
      ? COLLECTION.from
      : LAWYER_FEE_SCHEDULES[1].from;
  const schedule = scheduleOn(LAWYER_FEE_SCHEDULES, input.mandateDate);
  if (schedule === null || input.mandateDate < coveredFrom) {
    return notCovered(coveredFrom, "A mandate given");
  }
  const value = parseMinorUnits(input.value) ?? panic("Validated value");
  return Result.ok({
    stage: input.stage,
    mandateDate: input.mandateDate,
    claim: input.claim,
    clients: input.clients,
    schedule,
    value: value < MAX_VALUE ? value : MAX_VALUE,
    main: main ?? panic("Validated main fee"),
    fees,
  });
};

const unitFee = (stage: ReadStage, value: bigint): bigint =>
  stage.claim === "undisputed-collection" && value <= COLLECTION.smallClaimUpTo
    ? COLLECTION.smallClaimFee
    : feeAtValue(stage.schedule, value);

/** The main fee rises for further clients (Nr. 1008); no other fee does. */
const appliedRate = (fee: ReadFee, clients: number): number =>
  fee.kind === "main"
    ? fee.rate +
      Math.min((clients - 1) * INCREASE_PER_CLIENT, MAX_CLIENT_INCREASE)
    : fee.rate;

const feeAmount = (unit: bigint, rate: number): bigint => {
  const amount = divideHalfUp(unit * BigInt(rate), RATE_SCALE);
  return amount < MINIMUM_FEE ? MINIMUM_FEE : amount;
};

/** How much of an earlier stage's main fee counts towards the next stage's. */
const creditFrom = (earlier: ReadStage, value: bigint): bigint => {
  const unit = unitFee(earlier, value);
  const rate = appliedRate(earlier.main, earlier.clients);
  if (earlier.stage !== "pre-litigation") {
    return feeAmount(unit, rate);
  }
  return rate <= MAX_HALVED_RATE
    ? divideHalfUp(feeAmount(unit, rate), 2n)
    : divideHalfUp(unit * MAX_CREDIT_RATE, RATE_SCALE);
};

/**
 * The stage whose fee is credited on `stage`: the business fee on the first
 * court stage after it, the payment-order fee on the lawsuit after it. An
 * appeal and enforcement take no credit.
 */
const creditedStage = (
  stage: LawyerFeeStage,
  stages: readonly ReadStage[],
): ReadStage | null => {
  const find = (wanted: LawyerFeeStage) =>
    stages.find((candidate) => candidate.stage === wanted) ?? null;
  switch (stage) {
    case "payment-order":
      return find("pre-litigation");
    case "first-instance":
      return find("payment-order") ?? find("pre-litigation");
    case "pre-litigation":
    case "appeal":
    case "enforcement":
      return null;
    default:
      stage satisfies never;
      return panic("Unknown fee stage");
  }
};

const min = (left: bigint, right: bigint): bigint =>
  left < right ? left : right;

/** Combinations whose credit the statute and the case law do not settle. */
const unsettledCredit = (
  stages: readonly ReadStage[],
): Result<never, GermanFeeRefusal> | null => {
  const named = (wanted: LawyerFeeStage) =>
    stages.find(({ stage }) => stage === wanted);
  const letter = named("pre-litigation");
  const order = named("payment-order");
  const lawsuit = named("first-instance");
  if (
    letter !== undefined &&
    order !== undefined &&
    lawsuit !== undefined &&
    (letter.value !== order.value || order.value !== lawsuit.value)
  ) {
    // BGH, 28 October 2010, VII ZB 116/09 credits the whole payment-order fee
    // on the lawsuit where all three values are the same.
    return Result.err({
      code: "credit_unsettled",
      message:
        "How fees are credited from a letter through a payment order to a lawsuit is settled only where all three have the same value",
      hint: "Calculate the stages with one value, or two stages at a time, and decide the credit between them.",
    });
  }
  if (
    letter !== undefined &&
    order === undefined &&
    lawsuit === undefined &&
    named("appeal") !== undefined
  ) {
    return Result.err({
      code: "credit_unsettled",
      message:
        "The credit of a pre-litigation fee directly on an appeal is not calculated",
      hint: "Add the first-instance stage, or calculate the two stages separately and decide the credit between them.",
    });
  }
  return null;
};

const readStages = (
  request: LawyerFeesRequest,
): Result<readonly ReadStage[], GermanFeeRefusal> => {
  const issues: CalculatorIssue[] = [];
  const stages: ReadStage[] = [];
  let refusal: GermanFeeRefusal | null = null;
  if (request.stages.length === 0) {
    issues.push({
      path: "stages",
      code: "missing",
      message: "Name at least one stage",
    });
  }
  for (const [index, input] of request.stages.entries()) {
    if (
      request.stages.findIndex(({ stage }) => stage === input.stage) !== index
    ) {
      issues.push({
        path: `stages[${String(index)}].stage`,
        code: "duplicate_stage",
        message: `The stage ${input.stage} is listed twice`,
      });
      continue;
    }
    const read = readStage(input, index);
    if (Result.isOk(read)) {
      stages.push(read.value);
    } else if ("code" in read.error) {
      refusal ??= read.error;
    } else {
      for (const issue of read.error) {
        issues.push(issue);
      }
    }
  }
  const [first, ...rest] = issues;
  if (first !== undefined) {
    return invalidFeeInput([first, ...rest]);
  }
  if (refusal !== null) {
    return Result.err(refusal);
  }
  return (
    unsettledCredit(stages) ??
    Result.ok(
      stages.toSorted(
        (left, right) =>
          LAWYER_FEE_STAGES.indexOf(left.stage) -
          LAWYER_FEE_STAGES.indexOf(right.stage),
      ),
    )
  );
};

const assumptionsFor = (
  stages: readonly ReadStage[],
): readonly LawyerFeeAssumption[] => {
  const credited = stages.some(
    ({ stage }) => creditedStage(stage, stages) !== null,
  );
  const demanding = stages.some(
    ({ main, claim }) =>
      main.number === "2300" &&
      main.rate >
        (claim === "undisputed-collection"
          ? COLLECTION.ordinaryRate
          : ORDINARY_BUSINESS_RATE),
  );
  const earned = (number: LawyerFeeNumber) =>
    stages.some(({ fees }) => fees.some((fee) => fee.number === number));
  return [
    ...(credited
      ? ([
          { code: "same-claim-in-every-stage" },
          { code: "credited-within-two-calendar-years" },
        ] as const)
      : []),
    { code: "expenses-as-flat-rate" },
    ...(demanding ? [{ code: "extensive-or-difficult-work" } as const] : []),
    ...(earned("3308") ? [{ code: "default-order-unopposed" } as const] : []),
    ...(stages.some(({ fees }) => fees.some((fee) => fee.kind === "settlement"))
      ? [{ code: "settlement-of-a-dispute" } as const]
      : []),
    ...(stages.some(({ stage }) => stage === "enforcement")
      ? [
          {
            code: "enforcement-value-includes-interest-and-expenses",
          } as const,
        ]
      : []),
  ];
};

export const calculateLawyerFees = (
  request: LawyerFeesRequest,
): Result<LawyerFeesAnswer, GermanFeeRefusal> => {
  const read = readStages(request);
  if (Result.isError(read)) {
    return read;
  }
  const stages = read.value;
  const citations = createCitations();
  const totals = { net: 0n, vat: 0n };
  const answers = stages.map((stage): LawyerFeeStageAnswer => {
    const { mandateDate } = stage;
    const cite = (
      section: string,
      role: CalculatorProvision["role"],
      act: "RVG" | "UStG" = "RVG",
    ) => {
      citations.cite({ act, section, role }, mandateDate);
    };
    cite("§ 60 Abs. 1", "transitional");
    const unit = unitFee(stage, stage.value);
    cite(
      stage.claim === "undisputed-collection" &&
        stage.value <= COLLECTION.smallClaimUpTo
        ? "§ 13 Abs. 2"
        : "§ 13 Abs. 1",
      "rate",
    );
    if (stage.clients > 1) {
      cite("Nr. 1008 VV", "fee");
    }
    const lines = stage.fees.map((fee) => {
      cite(`Nr. ${fee.number} VV`, "fee");
      const rate = appliedRate(fee, stage.clients);
      return { number: fee.number, rate, amount: feeAmount(unit, rate) };
    });
    const earned = lines.reduce((sum, { amount }) => sum + amount, 0n);
    const mainAmount = feeAmount(unit, appliedRate(stage.main, stage.clients));

    const from = creditedStage(stage.stage, stages);
    // The credit counts at the value both stages share, and never exceeds
    // the fee it is credited on.
    const credit =
      from === null
        ? 0n
        : min(creditFrom(from, min(from.value, stage.value)), mainAmount);
    if (from !== null) {
      cite("§ 15a Abs. 1", "credit");
      cite(
        from.stage === "pre-litigation"
          ? "Vorbem. 3 Abs. 4 VV"
          : `Anm. zu Nr. ${from.main.number === "3307" ? "3307" : "3305"} VV`,
        "credit",
      );
    }
    // The flat rate reads the fees as earned, before any credit.
    cite("Nr. 7002 VV", "expenses");
    const expenses = min(
      divideHalfUp(earned * EXPENSES_PERCENT, 100n),
      MAX_EXPENSES,
    );
    const net = earned - credit + expenses;
    const vat =
      request.vat === "charged" ? divideHalfUp(net * VAT_PERCENT, 100n) : 0n;
    if (request.vat === "charged") {
      cite("Nr. 7008 VV", "tax");
      cite("§ 12 Abs. 1", "tax", "UStG");
    }
    totals.net += net;
    totals.vat += vat;
    return {
      stage: stage.stage,
      mandateDate,
      scheduleFrom: stage.schedule.from,
      value: formatMinorUnits(stage.value),
      fees: lines.map(({ number, rate, amount }) => ({
        number,
        rate: formatRate(rate),
        unitFee: formatMinorUnits(unit),
        amount: formatMinorUnits(amount),
      })),
      credit:
        from === null
          ? null
          : { from: from.stage, amount: formatMinorUnits(credit) },
      expenses: formatMinorUnits(expenses),
      net: formatMinorUnits(net),
      vat: formatMinorUnits(vat),
      gross: formatMinorUnits(net + vat),
    };
  });
  return Result.ok({
    calculator: "german-lawyer-fees",
    currency: "EUR",
    stages: answers,
    totals: {
      net: formatMinorUnits(totals.net),
      vat: formatMinorUnits(totals.vat),
      gross: formatMinorUnits(totals.net + totals.vat),
    },
    provisions: citations.all(),
    assumptions: assumptionsFor(stages),
  });
};
