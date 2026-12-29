import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";

import type {
  LawyerFeesAnswer,
  LawyerFeesRequest,
  LawyerFeeStageInput,
} from "@/api/lib/calculators/german-fees/lawyer-fees";
import { calculateLawyerFees } from "@/api/lib/calculators/german-fees/lawyer-fees";
import type { GermanFeeRefusal } from "@/api/lib/calculators/german-fees/refusal";

// Worked by hand from § 13 RVG and Anlage 1 RVG. At a value of EUR 5 000 the
// fee at a rate of 1.0 is 354.50 from 1 June 2025 and 334.00 before.

const stage = (
  name: LawyerFeeStageInput["stage"],
  fees: LawyerFeeStageInput["fees"],
  overrides: Partial<LawyerFeeStageInput> = {},
): LawyerFeeStageInput => ({
  stage: name,
  mandateDate: "2026-02-02",
  value: "5000",
  clients: 1,
  claim: "ordinary",
  fees,
  ...overrides,
});

const letter = (overrides: Partial<LawyerFeeStageInput> = {}, rate = "1.3") =>
  stage("pre-litigation", [{ number: "2300", rate }], overrides);
const order = (overrides: Partial<LawyerFeeStageInput> = {}) =>
  stage("payment-order", [{ number: "3305" }], overrides);
const lawsuit = (overrides: Partial<LawyerFeeStageInput> = {}) =>
  stage("first-instance", [{ number: "3100" }, { number: "3104" }], overrides);

const run = (
  stages: LawyerFeesRequest["stages"],
  vat: LawyerFeesRequest["vat"] = "charged",
) => calculateLawyerFees({ stages, vat });

const answer = (
  stages: LawyerFeesRequest["stages"],
  vat?: LawyerFeesRequest["vat"],
): LawyerFeesAnswer => {
  const result = run(stages, vat);
  return Result.isOk(result)
    ? result.value
    : panic(`Expected an answer, got ${JSON.stringify(result.error)}`);
};

const refusal = (stages: LawyerFeesRequest["stages"]): GermanFeeRefusal => {
  const result = run(stages);
  return Result.isError(result)
    ? result.error
    : panic("Expected a refusal, got an answer");
};

const issues = (stages: LawyerFeesRequest["stages"]) => {
  const refused = refusal(stages);
  return refused.code === "invalid_input"
    ? refused.issues.map(({ path, code }) => [path, code])
    : panic(`Expected invalid input, got ${refused.code}`);
};

describe("one stage", () => {
  test("a lawsuit earns its fees, the flat expenses and VAT", () => {
    // 1.3 × 354.50 = 460.85; 1.2 × 354.50 = 425.40; + 20 = 906.25;
    // 19 % = 172.1875 → 172.19.
    const result = answer([lawsuit()]);
    expect(result.stages).toEqual([
      {
        stage: "first-instance",
        mandateDate: "2026-02-02",
        scheduleFrom: "2025-06-01",
        value: "5000.00",
        fees: [
          { number: "3100", rate: "1.3", unitFee: "354.50", amount: "460.85" },
          { number: "3104", rate: "1.2", unitFee: "354.50", amount: "425.40" },
        ],
        credit: null,
        expenses: "20.00",
        net: "906.25",
        vat: "172.19",
        gross: "1078.44",
      },
    ]);
    expect(result.provisions.map(({ citation }) => citation)).toEqual([
      "§ 60 Abs. 1 RVG",
      "§ 13 Abs. 1 RVG",
      "Nr. 3100 VV RVG",
      "Nr. 3104 VV RVG",
      "Nr. 7002 VV RVG",
      "Nr. 7008 VV RVG",
      "§ 12 Abs. 1 UStG",
    ]);
  });

  test("a mandate given before 1 June 2025 keeps the earlier fees", () => {
    const [first] = answer([lawsuit({ mandateDate: "2025-05-31" })]).stages;
    expect(first?.fees.map(({ amount }) => amount)).toEqual([
      "434.20",
      "400.80",
    ]);
  });

  test("a small fee rises to EUR 15 and its expenses stay at a fifth", () => {
    // 0.3 × 49.00 = 14.70 → 15.00; 20 % = 3.00.
    const [first] = answer(
      [
        stage("enforcement", [{ number: "3309" }], {
          value: "200",
          mandateDate: "2024-01-10",
        }),
      ],
      "not-charged",
    ).stages;
    expect(first).toMatchObject({
      expenses: "3.00",
      net: "18.00",
      vat: "0.00",
      gross: "18.00",
    });
  });

  test("further clients raise the main fee only, by at most 2.0", () => {
    const rates = (clients: number) =>
      answer([lawsuit({ clients })]).stages[0]?.fees.map(({ rate }) => rate);
    expect(rates(3)).toEqual(["1.9", "1.2"]);
    expect(rates(7)).toEqual(["3.1", "1.2"]);
    expect(rates(8)).toEqual(["3.3", "1.2"]);
    expect(rates(40)).toEqual(["3.3", "1.2"]);
  });

  test("a value above EUR 30 million counts as EUR 30 million", () => {
    expect(answer([lawsuit({ value: "45000000" })]).stages[0]?.fees).toEqual(
      answer([lawsuit({ value: "30000000" })]).stages[0]?.fees,
    );
  });
});

describe("collecting an undisputed claim", () => {
  const collection = { claim: "undisputed-collection" } as const;

  test("a claim up to EUR 50 has its own fee (§ 13 Abs. 2)", () => {
    // 0.9 × 31.50 = 28.35; above EUR 50 it is 0.9 × 51.50 = 46.35.
    const fee = (value: string) =>
      answer([letter({ ...collection, value }, "0.9")]).stages[0]?.fees[0]
        ?.amount;
    expect(fee("50")).toBe("28.35");
    expect(fee("50.01")).toBe("46.35");
  });

  test("a rate above 1.3 is refused, one above 0.9 states its condition", () => {
    expect(issues([letter(collection, "1.4")])).toEqual([
      ["stages[0].fees[0].rate", "invalid_rate"],
    ]);
    const states = (rate: string) =>
      answer([letter(collection, rate)]).assumptions.some(
        ({ code }) => code === "extensive-or-difficult-work",
      );
    expect(states("0.9")).toBe(false);
    expect(states("1.0")).toBe(true);
  });

  test("a payment agreement is refused, a settled dispute is assumed", () => {
    const fees = [{ number: "2300", rate: "0.9" }, { number: "1000" }] as const;
    expect(issues([stage("pre-litigation", fees, collection)])).toEqual([
      ["stages[0].fees[1].number", "payment_agreement_not_covered"],
    ]);
    const settled = answer([stage("pre-litigation", fees)]);
    // 1.5 × 354.50 = 531.75.
    expect(settled.stages[0]?.fees[1]?.amount).toBe("531.75");
    expect(settled.assumptions).toContainEqual({
      code: "settlement-of-a-dispute",
    });
  });

  test("mandates before 1 June 2025 are refused", () => {
    expect(
      refusal([letter({ ...collection, mandateDate: "2025-05-31" }, "0.9")]),
    ).toMatchObject({ code: "regime_not_covered", coveredFrom: "2025-06-01" });
  });
});

describe("crediting an earlier stage", () => {
  test("half the business fee is credited on the lawsuit", () => {
    // 460.85 / 2 = 230.425 → 230.43; 906.25 − 230.43 = 675.82.
    const [first, second] = answer([letter(), lawsuit()]).stages;
    expect(first?.net).toBe("480.85");
    expect(second).toMatchObject({
      credit: { from: "pre-litigation", amount: "230.43" },
      expenses: "20.00",
      net: "675.82",
    });
  });

  test("the credit stops at a rate of 0.75", () => {
    // Half of 1.8 is 0.9; 0.75 × 354.50 = 265.875 → 265.88.
    expect(answer([letter({}, "1.8"), lawsuit()]).stages[1]?.credit).toEqual({
      from: "pre-litigation",
      amount: "265.88",
    });
  });

  test("only the part of the claim that went on is credited", () => {
    // The lawsuit is about EUR 2 000: unit 176.00, 0.65 × 176.00 = 114.40.
    expect(
      answer([letter(), lawsuit({ value: "2000" })]).stages[1]?.credit?.amount,
    ).toBe("114.40");
  });

  test("the earlier stage's own schedule sets what is credited", () => {
    // 1.3 × 334.00 = 434.20; half is 217.10.
    expect(
      answer([letter({ mandateDate: "2025-03-03" }), lawsuit()]).stages[1]
        ?.credit?.amount,
    ).toBe("217.10");
  });

  test("letter, payment order and lawsuit chain their credits", () => {
    // BGH VII ZB 116/09: half the business fee on the payment order, then the
    // whole payment-order fee of 354.50 on the lawsuit.
    const result = answer([lawsuit(), order(), letter()]);
    expect(
      result.stages.map(({ stage: name, credit, net, vat, gross }) => [
        name,
        credit?.amount ?? null,
        net,
        vat,
        gross,
      ]),
    ).toEqual([
      ["pre-litigation", null, "480.85", "91.36", "572.21"],
      ["payment-order", "230.43", "144.07", "27.37", "171.44"],
      ["first-instance", "354.50", "551.75", "104.83", "656.58"],
    ]);
    expect(result.totals).toEqual({
      net: "1176.67",
      vat: "223.56",
      gross: "1400.23",
    });
  });

  test("a chain with different values is refused", () => {
    expect(refusal([letter(), order(), lawsuit({ value: "3000" })]).code).toBe(
      "credit_unsettled",
    );
  });

  test("a letter followed directly by an appeal is refused", () => {
    const appeal = stage("appeal", [{ number: "3200" }]);
    expect(refusal([letter(), appeal]).code).toBe("credit_unsettled");
    expect(answer([letter(), lawsuit(), appeal]).stages[2]?.credit).toBeNull();
  });
});

describe("input the calculator cannot use", () => {
  test("every unusable field is named at once", () => {
    expect(
      issues([
        stage("first-instance", [{ number: "3305" }, { number: "3100" }], {
          value: "0",
          mandateDate: "2.2.2026",
          clients: 0,
        }),
        stage("appeal", [
          { number: "3200", rate: "1.6" },
          { number: "3202" },
          { number: "3203" },
        ]),
        stage("payment-order", [{ number: "3308" }]),
        letter({}, "2.6"),
      ]),
    ).toEqual([
      ["stages[0].value", "invalid_amount"],
      ["stages[0].mandateDate", "invalid_date"],
      ["stages[0].clients", "invalid_count"],
      ["stages[0].fees[0].number", "wrong_stage"],
      ["stages[1].fees[0].rate", "fixed_rate"],
      ["stages[1].fees[2].number", "duplicate_fee"],
      ["stages[2].fees", "missing_main_fee"],
      ["stages[3].fees[0].rate", "invalid_rate"],
    ]);
  });

  test("a mandate before 2021 is refused", () => {
    expect(refusal([lawsuit({ mandateDate: "2020-12-31" })])).toMatchObject({
      code: "regime_not_covered",
      coveredFrom: "2021-01-01",
    });
  });

  test("a repeated or missing stage is refused", () => {
    expect(issues([order(), order()])).toEqual([
      ["stages[1].stage", "duplicate_stage"],
    ]);
    expect(issues([])).toEqual([["stages", "missing"]]);
  });
});
