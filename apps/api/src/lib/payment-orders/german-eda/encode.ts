import { panic, Result } from "better-result";

import { normalizeIban } from "@stll/invoicing";

import { parseMinorUnits } from "@/api/lib/calculators/amounts";
import {
  CLAIM_CATALOGUE,
  CLAIM_REQUIREMENTS,
  type ClaimRequirement,
} from "@/api/lib/payment-orders/german-eda/claim-catalogue";
import {
  PAYMENT_ORDER_COURTS,
  UELZEN_NUMBER_PREFIX,
} from "@/api/lib/payment-orders/german-eda/courts";
import {
  applicationRecord,
  blank,
  createFieldWriter,
  encodeRecords,
  type FieldWriter,
  type PaymentOrderIssue,
  record,
} from "@/api/lib/payment-orders/german-eda/records";
import type {
  AncillaryClaim,
  CatalogueClaim,
  PaymentOrderAddress,
  PaymentOrderApplication,
  PaymentOrderClaim,
  PaymentOrderFileRequest,
  PaymentOrderInterest,
  PaymentOrderParty,
  PaymentOrderRespondent,
} from "@/api/lib/payment-orders/german-eda/request";

/**
 * Writes applications for payment orders as the file the payment-order courts
 * read, by the record layout KEZI 01, format 4.0, version 00, as of
 * 27 October 2026 (EDA-SB_KEZI_01_4000_MBA). The records are named here as
 * there: C02 is the claimant's first record.
 */

/** The courts take files of up to 10 MB. */
const MAX_FILE_BYTES = 10_000_000;

const LAWYER_NUMBERS = { from: "50000", to: "79999" } as const;

const MAX_REPRESENTATIVES = 6;

export type PaymentOrderFile = {
  bytes: Uint8Array;
  records: number;
  /** Applications, by position, the court will go on with on paper. */
  continuedOnPaper: readonly number[];
};

export type PaymentOrderRefusal = {
  code: "invalid_input";
  message: string;
  issues: readonly PaymentOrderIssue[];
};

type Records = readonly string[];

/** 50000 to 79999 are lawyers' numbers, the others are claimants'. */
const participantNumber = (
  fields: FieldWriter,
  value: string,
  path: string,
  owner: "lawyer" | "claimant",
): string => {
  const written = fields.digits(value, { path, width: 8 });
  if (written.trim() === "") {
    return written;
  }
  const serial = written.slice(2, 7);
  const isLawyer = serial >= LAWYER_NUMBERS.from && serial <= LAWYER_NUMBERS.to;
  if (serial === "00000" || isLawyer !== (owner === "lawyer")) {
    fields.report(
      path,
      "wrong_participant",
      `This number does not belong to a ${owner}`,
    );
  }
  return written;
};

const postalCode = (fields: FieldWriter, value: string, path: string) =>
  fields.digits(value, { path, width: 5 });

/** C04, C06, C15 and C18: the country field stays blank within Germany. */
const addressFields = (
  fields: FieldWriter,
  address: PaymentOrderAddress,
  path: string,
): Records => [
  fields.text(address.street, { path: `${path}.street`, width: 35 }),
  postalCode(fields, address.postalCode, `${path}.postalCode`),
  fields.text(address.city, { path: `${path}.city`, width: 27 }),
];

const SALUTATIONS = { neutral: "0", mr: "1", ms: "2" } as const;

/** C02 and C03, C13 and C14: a person's names, or a name over four fields. */
const nameRecords = (
  fields: FieldWriter,
  mark: "AS" | "AG",
  party: PaymentOrderParty,
  path: string,
): Records => {
  if (party.kind === "person") {
    return [
      applicationRecord(mark, "01", [
        SALUTATIONS[party.salutation],
        blank(35),
        fields.text(party.firstName, { path: `${path}.firstName`, width: 35 }),
        fields.text(party.lastName, { path: `${path}.lastName`, width: 35 }),
      ]),
    ];
  }
  const [first = "", second = "", third = "", fourth = ""] = fields.split(
    party.name,
    `${path}.name`,
    [35, 35, 35, 35],
  );
  const form =
    party.kind === "company"
      ? ` ${fields.text(party.legalForm, { path: `${path}.legalForm`, width: 35 })}`
      : `${party.kind === "sole-trader" ? "3" : "4"}${blank(35)}`;
  const continued = `${third}${fourth}`.trim() !== "";
  return [
    applicationRecord(mark, "01", [form, first, second]),
    ...(continued ? [applicationRecord(mark, "02", [third, fourth])] : []),
  ];
};

/** C05 and C06, C17 and C18. */
const representativeRecords = (
  fields: FieldWriter,
  mark: "ASGV" | "AGGV",
  party: PaymentOrderParty,
  path: string,
): Records => {
  const { representatives } = party;
  const needed = { person: 0, "sole-trader": 0, company: 1, "gmbh-co-kg": 2 }[
    party.kind
  ];
  if (
    representatives.length < needed ||
    representatives.length > MAX_REPRESENTATIVES
  ) {
    fields.report(
      `${path}.representatives`,
      "wrong_count",
      party.kind === "gmbh-co-kg"
        ? "Name the general partner first and then who acts for it, six at most"
        : `Name ${needed === 0 ? "up to" : "one to"} six legal representatives`,
    );
  }
  // Post for these parties goes to the first representative.
  const servedThroughFirst =
    party.kind === "person" || party.kind === "sole-trader";
  return representatives.flatMap((representative, index) => {
    const at = `${path}.representatives[${String(index)}]`;
    if (
      index === 0 &&
      servedThroughFirst &&
      representative.address === undefined
    ) {
      fields.report(
        `${at}.address`,
        "missing",
        "The first representative of a person needs an address for service",
      );
    }
    return [
      applicationRecord(mark, "01", [
        fields.text(representative.role, { path: `${at}.role`, width: 35 }),
        fields.text(representative.name, { path: `${at}.name`, width: 35 }),
      ]),
      ...(representative.address === undefined
        ? []
        : [
            applicationRecord(
              mark,
              "02",
              addressFields(fields, representative.address, `${at}.address`),
            ),
          ]),
    ];
  });
};

const TRIAL_COURTS = {
  "local-court": "1",
  "regional-court": "2",
  "regional-court-commercial": "3",
  "family-court": "6",
  "social-court": "8",
} as const;

const respondentRecords = (
  fields: FieldWriter,
  respondent: PaymentOrderRespondent,
  path: string,
): Records => {
  const { trialCourt } = respondent;
  return [
    ...nameRecords(fields, "AG", respondent, path),
    applicationRecord("AG", "03", addressFields(fields, respondent, path)),
    applicationRecord("AG", "04", [
      TRIAL_COURTS[trialCourt.kind],
      postalCode(
        fields,
        trialCourt.postalCode,
        `${path}.trialCourt.postalCode`,
      ),
      fields.text(trialCourt.city, {
        path: `${path}.trialCourt.city`,
        width: 30,
      }),
    ]),
    ...representativeRecords(fields, "AGGV", respondent, path),
  ];
};

const claimantRecords = (
  fields: FieldWriter,
  { claimants }: PaymentOrderApplication,
  path: string,
): Records => {
  if (claimants.kind === "registered") {
    return [];
  }
  if (claimants.parties.length === 0) {
    fields.report(`${path}.claimants`, "missing", "Name a claimant");
  }
  return claimants.parties.flatMap((party, index) => {
    const at = `${path}.claimants.parties[${String(index)}]`;
    return [
      ...nameRecords(fields, "AS", party, at),
      applicationRecord("AS", "03", addressFields(fields, party, at)),
      ...representativeRecords(fields, "ASGV", party, at),
    ];
  });
};

/** C10: always sent, since the mandate's day decides which fees apply. */
const lawyerRecord = (
  fields: FieldWriter,
  { lawyer, ancillaryClaims }: PaymentOrderApplication,
  path: string,
): string => {
  const at = `${path}.lawyer`;
  if (
    ancillaryClaims?.lawyerFee !== undefined &&
    lawyer.creditedFee === undefined
  ) {
    fields.report(
      `${at}.creditedFee`,
      "missing",
      "A pre-litigation fee is claimed, so state the part credited on this procedure's fee",
    );
  }
  return applicationRecord("ASPVA", "00", [
    blank(35),
    fields.date(lawyer.mandateDate, `${at}.mandateDate`),
    blank(8),
    lawyer.creditedFee === undefined
      ? blank(10)
      : fields.amount(lawyer.creditedFee, {
          path: `${at}.creditedFee`,
          width: 10,
        }),
    fields.flag(lawyer.declaresExtensiveWork),
    blank(7),
    blank(4),
    fields.flag(!lawyer.claimantDeductsInputTax),
    fields.flag(lawyer.vat === "not-charged"),
  ]);
};

/** C11. */
const bankRecords = (
  fields: FieldWriter,
  { bankAccount }: PaymentOrderApplication,
  path: string,
): Records => {
  if (bankAccount === undefined) {
    return [];
  }
  const at = `${path}.bankAccount`;
  const iban = normalizeIban(bankAccount.iban);
  if (iban === null) {
    fields.report(`${at}.iban`, "invalid_iban", "Check the IBAN");
  }
  const bic = bankAccount.bic?.toUpperCase();
  if (bic === undefined && iban !== null && !iban.startsWith("DE")) {
    fields.report(`${at}.bic`, "missing", "A foreign IBAN needs its BIC");
  }
  if (
    bic !== undefined &&
    !/^[A-Z]{6}[A-Z0-9]{2}(?:[A-Z0-9]{3})?$/u.test(bic)
  ) {
    fields.report(
      `${at}.bic`,
      "invalid_bic",
      "Use a BIC of 8 or 11 characters",
    );
  }
  return [
    applicationRecord("BANK", "00", [
      bankAccount.holder === "claimant" ? "1" : "2",
      (iban ?? "").padEnd(34),
      fields.optionalText(bic, { path: `${at}.bic`, width: 11 }),
    ]),
  ];
};

const periodFields = (
  fields: FieldWriter,
  period: { from?: string | undefined; until?: string | undefined },
  path: string,
): Records => {
  if (
    period.from !== undefined &&
    period.until !== undefined &&
    period.until < period.from
  ) {
    fields.report(
      `${path}.until`,
      "ends_before_start",
      "The period ends early",
    );
  }
  return [
    fields.optionalDate(period.from, `${path}.from`),
    fields.optionalDate(period.until, `${path}.until`),
  ];
};

const rateKind = (interest: PaymentOrderInterest): string =>
  interest.rate.kind === "fixed" ? "F" : "B";

/** The rate, its kind and its period, as C29 to C34 end. */
const ancillaryInterest = (
  fields: FieldWriter,
  { interest }: AncillaryClaim,
  path: string,
): Records =>
  interest === undefined
    ? [blank(18)]
    : [
        fields.percent(interest.rate.percent, `${path}.interest.rate.percent`),
        rateKind(interest),
        ...periodFields(fields, interest, `${path}.interest`),
      ];

const requirementMet = (
  requirement: ClaimRequirement,
  claim: CatalogueClaim,
  respondents: PaymentOrderApplication["respondents"],
): boolean => {
  switch (requirement) {
    case "premises":
      return claim.premises !== undefined;
    case "contract-type":
      return claim.contractType !== undefined;
    case "description":
      return claim.description.trim() !== "";
    case "document-number":
      return (claim.documentNumber ?? "").trim() !== "";
    case "period":
      return claim.from !== undefined && claim.until !== undefined;
    case "social-court":
      return respondents.every(
        ({ trialCourt }) => trialCourt.kind === "social-court",
      );
    default:
      requirement satisfies never;
      return panic("Unknown claim requirement");
  }
};

/** C20 to C22. */
const catalogueRecords = (
  fields: FieldWriter,
  claim: CatalogueClaim,
  respondents: PaymentOrderApplication["respondents"],
  path: string,
): Records => {
  const requirement = CLAIM_REQUIREMENTS[claim.number];
  if (
    requirement !== undefined &&
    !requirementMet(requirement, claim, respondents)
  ) {
    fields.report(
      path,
      `missing_${requirement.replaceAll("-", "_")}`,
      `${CLAIM_CATALOGUE[claim.number]} (number ${String(claim.number)}) requires: ${requirement}`,
    );
  }
  if (claim.premises !== undefined && requirement !== "premises") {
    fields.report(
      `${path}.premises`,
      "not_applicable",
      `Claims under number ${String(claim.number)} take no premises`,
    );
  }
  if (claim.contractType !== undefined && requirement !== "contract-type") {
    fields.report(
      `${path}.contractType`,
      "not_applicable",
      `Claims under number ${String(claim.number)} take no contract type`,
    );
  }
  return [
    applicationRecord("ASPK", "00", [
      fields.count(claim.number, { path: `${path}.number`, width: 2 }),
      blank(2),
      blank(8),
      fields.text(claim.description, {
        path: `${path}.description`,
        width: 35,
      }),
      fields.optionalText(claim.documentNumber, {
        path: `${path}.documentNumber`,
        width: 35,
      }),
      ...periodFields(fields, claim, path),
      fields.amount(claim.amount, { path: `${path}.amount`, width: 10 }),
    ]),
    ...(claim.premises === undefined
      ? []
      : [
          applicationRecord("ASPZM", "00", [
            postalCode(
              fields,
              claim.premises.postalCode,
              `${path}.premises.postalCode`,
            ),
            fields.text(claim.premises.city, {
              path: `${path}.premises.city`,
              width: 27,
            }),
            blank(3),
            fields.optionalText(claim.premises.street, {
              path: `${path}.premises.street`,
              width: 35,
            }),
          ]),
        ]),
    ...(claim.contractType === undefined
      ? []
      : [
          applicationRecord("ASPZV", "00", [
            fields.text(claim.contractType, {
              path: `${path}.contractType`,
              width: 35,
            }),
          ]),
        ]),
  ];
};

/** C23 and C24. */
const otherClaimRecords = (
  fields: FieldWriter,
  claim: Extract<PaymentOrderClaim, { kind: "other" }>,
  path: string,
): Records => {
  const [first = "", second = ""] = fields.split(
    claim.description,
    `${path}.description`,
    [93, 70],
  );
  return [
    applicationRecord("ASPS", "01", [
      fields.amount(claim.amount, { path: `${path}.amount`, width: 10 }),
      ...periodFields(fields, claim, path),
      first,
    ]),
    ...(second.trim() === ""
      ? []
      : [applicationRecord("ASPS", "02", [second])]),
  ];
};

/** Catalogue numbers whose credit may state an initial rate of zero (C27). */
const ZERO_RATE_CREDITS: ReadonlySet<number> = new Set([15, 36, 46]);

/** C25 to C27, in the order the layout fixes. */
const claimDetailRecords = (
  fields: FieldWriter,
  claim: PaymentOrderClaim,
  path: string,
): Records => {
  const { assignment, consumerCredit } = claim;
  return [
    ...(assignment === undefined
      ? []
      : [
          applicationRecord("ABT", "00", [
            fields.date(assignment.date, `${path}.assignment.date`),
            fields.text(assignment.formerCreditor, {
              path: `${path}.assignment.formerCreditor`,
              width: 35,
            }),
            postalCode(
              fields,
              assignment.postalCode,
              `${path}.assignment.postalCode`,
            ),
            fields.text(assignment.city, {
              path: `${path}.assignment.city`,
              width: 27,
            }),
          ]),
        ]),
    ...claim.interest.map((interest, index) => {
      const at = `${path}.interest[${String(index)}]`;
      return applicationRecord("ZINS", "00", [
        fields.percent(interest.rate.percent, `${at}.rate.percent`),
        rateKind(interest),
        // Rates are yearly; the format's monthly and daily ones are not used.
        "1",
        ...periodFields(fields, interest, at),
        interest.amount === undefined
          ? blank(10)
          : fields.amount(interest.amount, { path: `${at}.amount`, width: 10 }),
      ]);
    }),
    ...(consumerCredit === undefined
      ? []
      : [
          applicationRecord("VKG", "00", [
            fields.date(
              consumerCredit.contractDate,
              `${path}.consumerCredit.contractDate`,
            ),
            fields.percent(
              consumerCredit.initialEffectiveRate,
              `${path}.consumerCredit.initialEffectiveRate`,
              claim.kind === "catalogue" && ZERO_RATE_CREDITS.has(claim.number)
                ? "allowed"
                : "refused",
            ),
          ]),
        ]),
  ];
};

/** C19: one for the whole application, before the first claim. */
const calculatedInterestRecords = (
  fields: FieldWriter,
  { calculatedInterest: interest }: PaymentOrderApplication,
  path: string,
): Records => {
  if (interest === undefined) {
    return [];
  }
  const at = `${path}.calculatedInterest`;
  return [
    applicationRecord("ZIAUS", "00", [
      ...periodFields(fields, interest, at),
      fields.amount(interest.amount, { path: `${at}.amount`, width: 10 }),
      interest.highestRate === undefined
        ? blank(5)
        : fields.percent(interest.highestRate, `${at}.highestRate`),
    ]),
  ];
};

/** C28 to C34. */
const ancillaryRecords = (
  fields: FieldWriter,
  { expenses, ancillaryClaims }: PaymentOrderApplication,
  path: string,
): Records => {
  const single = (
    mark: string,
    width: number,
    claim: AncillaryClaim | undefined,
    name: string,
  ): Records => {
    const at = `${path}.ancillaryClaims.${name}`;
    return claim === undefined
      ? []
      : [
          applicationRecord(mark, "00", [
            fields.amount(claim.amount, { path: `${at}.amount`, width }),
            ...ancillaryInterest(fields, claim, at),
          ]),
        ];
  };
  const optionalAmount = (value: string | undefined, at: string) =>
    value === undefined
      ? blank(8)
      : fields.amount(value, { path: at, width: 8 });
  const lawyerFee = ancillaryClaims?.lawyerFee;
  const lawyerFeePath = `${path}.ancillaryClaims.lawyerFee`;
  const others = ancillaryClaims?.others;
  return [
    ...(expenses === undefined
      ? []
      : [
          applicationRecord("AUSL", "00", [
            optionalAmount(
              expenses.formsAndPostage,
              `${path}.expenses.formsAndPostage`,
            ),
            optionalAmount(
              expenses.other?.amount,
              `${path}.expenses.other.amount`,
            ),
            expenses.other === undefined
              ? blank(35)
              : fields.text(expenses.other.reason, {
                  path: `${path}.expenses.other.reason`,
                  width: 35,
                }),
          ]),
        ]),
    ...single("MAHNK", 7, ancillaryClaims?.reminders, "reminders"),
    ...single("AUSK", 7, ancillaryClaims?.enquiries, "enquiries"),
    ...single("BKRL", 7, ancillaryClaims?.returnedDebit, "returnedDebit"),
    ...single("INKB", 10, ancillaryClaims?.collection, "collection"),
    ...(lawyerFee === undefined
      ? []
      : [
          applicationRecord("VV23", "00", [
            fields.amount(lawyerFee.amount, {
              path: `${lawyerFeePath}.amount`,
              width: 10,
            }),
            lawyerFee.value === undefined
              ? blank(10)
              : fields.amount(lawyerFee.value, {
                  path: `${lawyerFeePath}.value`,
                  width: 10,
                }),
            ...ancillaryInterest(fields, lawyerFee, lawyerFeePath),
          ]),
        ]),
    ...(others === undefined
      ? []
      : others.map((claim, index) => {
          const at = `${path}.ancillaryClaims.others[${String(index)}]`;
          return applicationRecord("ANF", "00", [
            fields.amount(claim.amount, { path: `${at}.amount`, width: 8 }),
            fields.text(claim.reason, { path: `${at}.reason`, width: 35 }),
            ...ancillaryInterest(fields, claim, at),
          ]);
        })),
  ];
};

/** C01, the record every application starts with. */
const headRecord = (
  fields: FieldWriter,
  application: PaymentOrderApplication,
  lawyerNumber: string,
  path: string,
): string => {
  const { claimants, respondents, counterPerformance } = application;
  const court = PAYMENT_ORDER_COURTS[application.court];
  const claimantNumber =
    claimants.kind === "registered"
      ? participantNumber(
          fields,
          claimants.number,
          `${path}.claimants.number`,
          "claimant",
        )
      : blank(8);
  if (application.court === "uelzen") {
    for (const [number, at] of [
      [lawyerNumber, "lawyerNumber"],
      [claimantNumber, `${path}.claimants.number`],
    ] as const) {
      if (number.trim() !== "" && !number.startsWith(UELZEN_NUMBER_PREFIX)) {
        fields.report(
          at,
          "number_not_accepted",
          "The court in Uelzen accepts only the numbers it issued itself",
        );
      }
    }
  }
  if (application.jointDebtors && respondents.length < 2) {
    fields.report(
      `${path}.jointDebtors`,
      "not_applicable",
      "Joint debtors need at least two respondents",
    );
  }
  return applicationRecord("KS", "00", [
    fields.text(application.reference, {
      path: `${path}.reference`,
      width: 35,
    }),
    claimantNumber,
    lawyerNumber,
    court.postalCode,
    court.city.padEnd(30),
    blank(11),
    blank(1),
    fields.flag(application.jointDebtors),
    fields.flag(counterPerformance !== "not-owed"),
    fields.flag(counterPerformance !== "rendered"),
    blank(4),
    fields.flag(application.litigationOnObjection),
  ]);
};

const applicationRecords = (
  fields: FieldWriter,
  application: PaymentOrderApplication,
  lawyerNumber: string,
  path: string,
): Records => {
  const { respondents, claims } = application;
  if (respondents.length === 0) {
    fields.report(`${path}.respondents`, "missing", "Name a respondent");
  }
  if (claims.length === 0) {
    fields.report(`${path}.claims`, "missing", "Name a claim");
  }
  return [
    headRecord(fields, application, lawyerNumber, path),
    ...claimantRecords(fields, application, path),
    lawyerRecord(fields, application, path),
    ...bankRecords(fields, application, path),
    ...respondents.flatMap((respondent, index) =>
      respondentRecords(
        fields,
        respondent,
        `${path}.respondents[${String(index)}]`,
      ),
    ),
    ...calculatedInterestRecords(fields, application, path),
    // The layout lists every catalogue claim before the first other one.
    ...(["catalogue", "other"] as const).flatMap((kind) =>
      claims.flatMap((claim, index) => {
        if (claim.kind !== kind) {
          return [];
        }
        const at = `${path}.claims[${String(index)}]`;
        return [
          ...(claim.kind === "catalogue"
            ? catalogueRecords(fields, claim, respondents, at)
            : otherClaimRecords(fields, claim, at)),
          ...claimDetailRecords(fields, claim, at),
        ];
      }),
    ),
    ...ancillaryRecords(fields, application, path),
  ];
};

/** Beyond these the court goes on by paper (EDA-Konditionen, 2.6.1.1). */
const exceedsMachineLimits = (
  application: PaymentOrderApplication,
): boolean => {
  const { claimants, respondents, claims } = application;
  const parties = claimants.kind === "listed" ? claimants.parties : [];
  const catalogue = claims.filter((claim) => claim.kind === "catalogue");
  const distinct = (values: readonly (object | string | undefined)[]) =>
    new Set(
      values
        .filter((value) => value !== undefined)
        .map((value) => JSON.stringify(value)),
    ).size;
  const representatives = parties.flatMap((party) => party.representatives);
  const interest = claims.flatMap((claim) => claim.interest);
  const calculated = application.calculatedInterest === undefined ? 0 : 1;
  return (
    parties.length > 6 ||
    representatives.length > 6 ||
    respondents.length > 5 ||
    catalogue.length > 45 ||
    distinct(catalogue.map(({ premises }) => premises)) > 4 ||
    distinct(catalogue.map(({ contractType }) => contractType)) > 4 ||
    claims.length - catalogue.length > 9 ||
    distinct(claims.map(({ assignment }) => assignment)) > 4 ||
    claims.filter((claim) => claim.consumerCredit !== undefined).length > 10 ||
    interest.length + calculated > 54 ||
    (application.ancillaryClaims?.others?.length ?? 0) > 5
  );
};

/** Section B: control sums over the records between header and trailer. */
const trailerRecord = (
  fields: FieldWriter,
  { applications }: PaymentOrderFileRequest,
  lawyerNumber: string,
  recordCount: number,
): string => {
  const claims = applications.flatMap((application) => application.claims);
  const total = (width: number, value: bigint | number) =>
    fields.count(value, { path: "applications", width });
  return record([
    "BB",
    lawyerNumber,
    total(7, applications.length),
    total(7, recordCount),
    total(
      7,
      claims.reduce(
        (sum, claim) => sum + (claim.kind === "catalogue" ? claim.number : 0),
        0,
      ),
    ),
    total(
      14,
      claims.reduce(
        (sum, { amount }) => sum + (parseMinorUnits(amount) ?? 0n),
        0n,
      ),
    ),
    total(15, 0),
    total(7, claims.length),
  ]);
};

export const encodePaymentOrderFile = (
  request: PaymentOrderFileRequest,
): Result<PaymentOrderFile, PaymentOrderRefusal> => {
  const fields = createFieldWriter();
  const { applications, software } = request;
  const lawyerNumber = participantNumber(
    fields,
    request.lawyerNumber,
    "lawyerNumber",
    "lawyer",
  );
  if (!/^[A-Z0-9]{6}$/u.test(request.fileName)) {
    fields.report(
      "fileName",
      "invalid_file_name",
      "Use six capital letters or digits",
    );
  }
  if (applications.length === 0) {
    fields.report("applications", "missing", "Add an application");
  }
  const header = record([
    "AA",
    lawyerNumber,
    fields.date(request.createdOn, "createdOn"),
    "01",
    blank(8),
    "4000",
    fields.optionalText(request.fileName, { path: "fileName", width: 6 }),
    blank(19),
    fields.optionalText(software?.name, { path: "software.name", width: 20 }),
    fields.optionalText(software?.version, {
      path: "software.version",
      width: 10,
    }),
  ]);
  const body = applications.flatMap((application, index) =>
    applicationRecords(
      fields,
      application,
      lawyerNumber,
      `applications[${String(index)}]`,
    ),
  );
  const trailer = trailerRecord(fields, request, lawyerNumber, body.length);
  if (fields.issues.length > 0) {
    return Result.err({
      code: "invalid_input",
      message: "The courts' format cannot hold some of this input",
      issues: fields.issues,
    });
  }
  const records = [header, ...body, trailer];
  const bytes = encodeRecords(records);
  if (bytes.length > MAX_FILE_BYTES) {
    return Result.err({
      code: "invalid_input",
      message: "The courts take files of up to 10 MB",
      issues: [
        {
          path: "applications",
          code: "too_large",
          message: "Split the applications over several files",
        },
      ],
    });
  }
  return Result.ok({
    bytes,
    records: records.length,
    continuedOnPaper: applications.flatMap((application, index) =>
      exceedsMachineLimits(application) ? [index] : [],
    ),
  });
};
