import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { formatMinorUnits } from "@/api/lib/calculators/amounts";
import { encodePaymentOrderFile } from "@/api/lib/payment-orders/german-eda/encode";
import type {
  CatalogueClaim,
  PaymentOrderApplication,
  PaymentOrderFileRequest,
  PaymentOrderRespondent,
} from "@/api/lib/payment-orders/german-eda/request";

// Expected positions are counted by hand from the published layout
// EDA-SB_KEZI_01_4000_MBA (27 October 2026), not taken from the encoder.

const invoice: CatalogueClaim = {
  kind: "catalogue",
  number: 43,
  description: "Rechnung",
  documentNumber: "2026-0815",
  from: "2026-09-01",
  amount: "5000.00",
  interest: [
    {
      rate: { kind: "above-base-rate", percent: "9" },
      from: "2026-10-02",
    },
  ],
};

const respondent: PaymentOrderRespondent = {
  kind: "person",
  salutation: "neutral",
  firstName: "Jörg",
  lastName: "Groß",
  street: "Müllerstraße 5",
  postalCode: "70182",
  city: "Stuttgart",
  representatives: [],
  trialCourt: {
    kind: "local-court",
    postalCode: "70190",
    city: "Stuttgart",
  },
};

const application = (
  overrides: Partial<PaymentOrderApplication> = {},
): PaymentOrderApplication => ({
  court: "stuttgart",
  reference: "12/26 Muster",
  claimants: {
    kind: "listed",
    parties: [
      {
        kind: "company",
        legalForm: "GmbH",
        name: "Muster Handels GmbH",
        street: "Firmenstraße 12",
        postalCode: "70190",
        city: "Stuttgart",
        representatives: [
          { role: "Geschäftsführer", name: "Friedensreich Tausendschön" },
        ],
      },
    ],
  },
  respondents: [respondent],
  jointDebtors: false,
  lawyer: {
    mandateDate: "2026-12-01",
    vat: "charged",
    claimantDeductsInputTax: true,
    declaresExtensiveWork: false,
  },
  claims: [invoice],
  counterPerformance: "rendered",
  litigationOnObjection: true,
  ...overrides,
});

const file = (
  overrides: Partial<PaymentOrderFileRequest> = {},
): PaymentOrderFileRequest => ({
  lawyerNumber: "07500001",
  createdOn: "2026-12-27",
  fileName: "MB0001",
  applications: [application()],
  ...overrides,
});

const accepted = (request: PaymentOrderFileRequest) => {
  const result = encodePaymentOrderFile(request);
  return Result.isOk(result)
    ? result.value
    : panic(`Expected a file, got ${JSON.stringify(result.error.issues)}`);
};

/** Each record as text; bytes above ASCII appear as `<hex>`. */
const records = (request: PaymentOrderFileRequest): readonly string[] => {
  const { bytes } = accepted(request);
  return Array.from({ length: bytes.length / 128 }, (_, index) =>
    String.fromCodePoint(...bytes.slice(index * 128, (index + 1) * 128)),
  );
};

const one = (overrides: Partial<PaymentOrderApplication>) =>
  file({ applications: [application(overrides)] });

const marks = (request: PaymentOrderFileRequest) =>
  records(request).map((line) => line.slice(0, 9).replaceAll(" ", "_"));

const issues = (request: PaymentOrderFileRequest) => {
  const result = encodePaymentOrderFile(request);
  return Result.isError(result)
    ? result.error.issues.map(({ path, code }) => [path, code])
    : panic("Expected a refusal, got a file");
};

/** Positions `from` to `to`, counted from 1 as the layout counts them. */
const at = (line: string | undefined, from: number, to: number) =>
  line?.slice(from - 1, to);

const find = (request: PaymentOrderFileRequest, mark: string) =>
  records(request).find(
    (line) => line.slice(0, 9).replaceAll(" ", "_") === mark,
  );

describe("a file with one application", () => {
  test("holds its records in the order the court requires", () => {
    expect(marks(file())).toEqual([
      "AA0750000",
      "01KS___00",
      "01AS___01",
      "01AS___03",
      "01ASGV_01",
      "01ASPVA00",
      "01AG___01",
      "01AG___03",
      "01AG___04",
      "01ASPK_00",
      "01ZINS_00",
      "BB0750000",
    ]);
  });

  test("header and trailer carry the number, the day and the control sums", () => {
    const lines = records(
      file({ software: { name: "Beispiel", version: "1.0" } }),
    );
    const header = lines[0];
    expect(at(header, 1, 34)).toBe("AA0750000126122701        4000MB00");
    expect(at(header, 35, 36)).toBe("01");
    expect(at(header, 56, 75)).toBe("Beispiel".padEnd(20));
    expect(at(header, 76, 85)).toBe("1.0".padEnd(10));
    // 1 application, 10 records, catalogue number 43, 500 000 cents, 1 claim.
    expect(lines.at(-1)?.trimEnd()).toBe(
      [
        "BB",
        "07500001",
        "0000001",
        "0000010",
        "0000043",
        "00000000500000",
        "000000000000000",
        "0000001",
      ].join(""),
    );
  });

  test("the first record names the court and the declarations", () => {
    const head = find(file(), "01KS___00");
    expect(at(head, 10, 44)).toBe("12/26 Muster".padEnd(35));
    expect(at(head, 45, 52)).toBe(" ".repeat(8));
    expect(at(head, 53, 60)).toBe("07500001");
    expect(at(head, 61, 65)).toBe("70154");
    expect(at(head, 66, 95)).toBe("Stuttgart".padEnd(30));
    // 108 joint debtors, 109 performance rendered, 110 none owed, 115 trial.
    expect(at(head, 96, 128)).toBe(`${" ".repeat(13)}X     X${" ".repeat(13)}`);
  });

  test("parties are written with their form, address and trial court", () => {
    const claimant = find(file(), "01AS___01");
    expect(at(claimant, 10, 10)).toBe(" ");
    expect(at(claimant, 11, 45)).toBe("GmbH".padEnd(35));
    expect(at(claimant, 46, 80)).toBe("Muster Handels GmbH".padEnd(35));
    const address = find(file(), "01AS___03");
    expect(at(address, 45, 76)).toBe(`70190${"Stuttgart".padEnd(27)}`);
    const debtor = find(file(), "01AG___01");
    expect(at(debtor, 10, 45)).toBe(`0${" ".repeat(35)}`);
    const court = find(file(), "01AG___04");
    expect(at(court, 10, 45)).toBe(`170190${"Stuttgart".padEnd(30)}`);
  });

  test("the claim and its interest are right-aligned numbers and short dates", () => {
    const claim = find(file(), "01ASPK_00");
    expect(at(claim, 10, 11)).toBe("43");
    expect(at(claim, 22, 56)).toBe("Rechnung".padEnd(35));
    expect(at(claim, 57, 91)).toBe("2026-0815".padEnd(35));
    expect(at(claim, 92, 113)).toBe("260901      0000500000");
    const interest = find(file(), "01ZINS_00");
    expect(at(interest, 10, 38)?.trimEnd()).toBe("09000B1261002");
  });

  test("letters outside ASCII take the bytes of the exchange conditions", () => {
    const line = find(
      one({
        respondents: [
          { ...respondent, firstName: "äöüÄÖÜß", lastName: "§€’&" },
        ],
      }),
      "01AG___01",
    );
    const codes = (text: string | undefined) =>
      Array.from(text ?? "", (character) => character.codePointAt(0));
    expect(codes(at(line, 46, 52))).toEqual([
      0x84, 0x94, 0x81, 0x8e, 0x99, 0x9a, 0xe1,
    ]);
    expect(codes(at(line, 81, 84))).toEqual([0xf5, 0x80, 0x27, 0x26]);
  });
});

describe("optional parts", () => {
  test("a long firm name runs on as in the courts' own example", () => {
    const party = {
      kind: "gmbh-co-kg",
      name: "Test-Gesellschaft für Finanzdienstleistungen aller Art im Bereich der europäischen Länder mit der Währung Euro GmbH & Co KG",
      representatives: [
        {
          role: "Test-Finanz-Verwaltungsgesellschaft",
          name: "mit beschr. Haftung",
        },
        { role: "Geschäftsführer", name: "Friedensreich Tausendschön" },
      ],
    } as const;
    const { street, postalCode, city, trialCourt } = respondent;
    const request = one({
      respondents: [{ ...party, street, postalCode, city, trialCourt }],
    });
    const first = find(request, "01AG___01");
    expect(at(first, 10, 45)).toBe(`4${" ".repeat(35)}`);
    expect(at(first, 81, 115)).toBe("eistungen aller Art im Bereich der ");
    const second = find(request, "01AG___02");
    expect(at(second, 45, 79)).toBe("Euro GmbH & Co KG".padEnd(35));
    expect(marks(request).filter((mark) => mark === "01AGGV_01")).toHaveLength(
      2,
    );
  });

  test("additions follow their claim, side claims close the application", () => {
    const request = one({
      bankAccount: { holder: "lawyer", iban: "DE89 3704 0044 0532 0130 00" },
      calculatedInterest: {
        from: "2026-09-01",
        until: "2026-09-30",
        amount: "12.34",
      },
      claims: [
        {
          kind: "other",
          description: "x".repeat(94),
          amount: "10",
          interest: [],
        },
        {
          ...invoice,
          number: 19,
          premises: { postalCode: "70190", city: "Stuttgart" },
          assignment: {
            date: "2026-10-01",
            formerCreditor: "Altgläubiger GmbH",
            postalCode: "70190",
            city: "Stuttgart",
          },
        },
        { ...invoice, number: 28, contractType: "Kauf", interest: [] },
      ],
      lawyer: { ...application().lawyer, creditedFee: "230.43" },
      expenses: { formsAndPostage: "3.50" },
      ancillaryClaims: {
        others: [{ amount: "40", reason: "Pauschale § 288 Abs. 5 BGB" }],
        lawyerFee: {
          amount: "572.21",
          interest: { rate: { kind: "fixed", percent: "5.125" } },
        },
        reminders: { amount: "5" },
      },
    });
    expect(marks(request).slice(5)).toEqual([
      "01ASPVA00",
      "01BANK_00",
      "01AG___01",
      "01AG___03",
      "01AG___04",
      "01ZIAUS00",
      "01ASPK_00",
      "01ASPZM00",
      "01ABT__00",
      "01ZINS_00",
      "01ASPK_00",
      "01ASPZV00",
      "01ASPS_01",
      "01ASPS_02",
      "01AUSL_00",
      "01MAHNK00",
      "01VV23_00",
      "01ANF__00",
      "BB0750000",
    ]);
    // Mandate day, no own expenses, 230.43 credited.
    expect(at(find(request, "01ASPVA00"), 45, 68)).toBe(
      "261201        0000023043",
    );
    expect(at(find(request, "01BANK_00"), 10, 44)).toBe(
      `2${"DE89370400440532013000".padEnd(34)}`,
    );
    expect(at(find(request, "01VV23_00"), 10, 35)).toBe(
      "0000057221          05125F",
    );
    // Numbers 19 and 28; 10.00 and twice 5 000.00; three claims.
    expect(at(records(request).at(-1), 25, 67)).toBe(
      `000004700000001001000${"0".repeat(15)}0000003`,
    );
  });

  test("a registered claimant replaces the claimant's records", () => {
    const request = one({
      claimants: { kind: "registered", number: "07000011" },
    });
    expect(marks(request)[2]).toBe("01ASPVA00");
    expect(at(find(request, "01KS___00"), 45, 60)).toBe("0700001107500001");
  });

  test("an application the court will continue on paper is named", () => {
    const many = Array.from({ length: 6 }, () => respondent);
    expect(
      accepted(
        file({
          applications: [
            application(),
            application({ respondents: many, jointDebtors: true }),
          ],
        }),
      ).continuedOnPaper,
    ).toEqual([1]);
  });
});

describe("input the format cannot hold", () => {
  test("names are never shortened or respelled", () => {
    expect(
      issues(
        one({
          respondents: [
            { ...respondent, firstName: "René", lastName: "x".repeat(36) },
          ],
        }),
      ),
    ).toEqual([
      ["applications[0].respondents[0].firstName", "unsupported_character"],
      ["applications[0].respondents[0].lastName", "too_long"],
    ]);
  });

  test("numbers belong to their owner and to the court", () => {
    expect(issues(file({ lawyerNumber: "07000011" }))).toEqual([
      ["lawyerNumber", "wrong_participant"],
    ]);
    expect(issues(one({ court: "uelzen" }))).toEqual([
      ["lawyerNumber", "number_not_accepted"],
    ]);
  });

  test("a catalogue number without its required addition is refused", () => {
    const refused = (claim: Partial<CatalogueClaim>) =>
      issues(one({ claims: [{ ...invoice, ...claim }] })).map(
        ([, code]) => code,
      );
    expect(refused({ number: 19 })).toEqual(["missing_premises"]);
    expect(refused({ number: 28 })).toEqual(["missing_contract_type"]);
    expect(refused({ number: 70 })).toEqual(["missing_period"]);
    expect(refused({ number: 95 })).toEqual(["missing_social_court"]);
    expect(refused({ contractType: "Kauf" })).toEqual(["not_applicable"]);
  });

  test("a claimed pre-litigation fee needs its credit", () => {
    expect(
      issues(one({ ancillaryClaims: { lawyerFee: { amount: "572.21" } } })),
    ).toEqual([["applications[0].lawyer.creditedFee", "missing"]]);
  });

  test("a company needs who acts for it, a represented person an address", () => {
    const [company] = [application().claimants].flatMap((claimants) =>
      claimants.kind === "listed" ? claimants.parties : [],
    );
    expect(
      issues(
        one({
          claimants: {
            kind: "listed",
            parties: [
              {
                ...(company ?? panic("The sample has a claimant")),
                representatives: [],
              },
            ],
          },
          respondents: [
            {
              ...respondent,
              representatives: [{ role: "Betreuer", name: "Erika Muster" }],
            },
          ],
        }),
      ),
    ).toEqual([
      ["applications[0].claimants.parties[0].representatives", "wrong_count"],
      ["applications[0].respondents[0].representatives[0].address", "missing"],
    ]);
  });

  test("an empty file and unusable amounts, rates and dates are refused", () => {
    expect(issues(file({ applications: [], fileName: "mb1" }))).toEqual([
      ["fileName", "invalid_file_name"],
      ["applications", "missing"],
    ]);
    expect(
      issues(
        one({
          claims: [
            {
              ...invoice,
              amount: "100000000",
              from: "2026-02-30",
              interest: [{ rate: { kind: "fixed", percent: "0" } }],
            },
          ],
        }),
      ).map(([, code]) => code),
    ).toEqual(["invalid_date", "too_large", "invalid_rate"]);
  });
});

test("an accepted text is written whole, and every record has 128 bytes", async () => {
  await assertProperty(
    "an accepted text is written whole, and every record has 128 bytes",
    fc.property(
      fc.string({ unit: "binary", minLength: 1, maxLength: 40 }),
      fc.bigInt({ min: 1n, max: 9_999_999_999n }),
      (lastName, cents) => {
        const amount = formatMinorUnits(cents);
        const result = encodePaymentOrderFile(
          one({
            respondents: [{ ...respondent, lastName }],
            claims: [{ ...invoice, amount }],
          }),
        );
        if (Result.isError(result)) {
          expect(result.error.issues.map(({ path }) => path)).toEqual(
            result.error.issues.map(
              () => "applications[0].respondents[0].lastName",
            ),
          );
          return;
        }
        const { bytes } = result.value;
        expect(bytes.length).toBe(result.value.records * 128);
        const text = String.fromCodePoint(...bytes);
        expect(text).toContain(String(cents).padStart(10, "0"));
        const ascii = lastName.trim();
        if (/^[\x20-\x7e]+$/u.test(ascii)) {
          expect(text).toContain(ascii.padEnd(35));
        }
      },
    ),
  );
});
