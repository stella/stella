import type {
  CalculatorCountry,
  CalculatorProvisionRole,
} from "@/api/lib/calculators/contract";
import type { ReferenceRateSeriesId } from "@/api/lib/reference-rates/series";

/**
 * The statutory late-payment interest rules stella calculates, one owner per
 * jurisdiction and relationship. Every number here is read from the cited
 * provision; the rate itself always comes from the stored official series.
 */

export const LATE_INTEREST_JURISDICTIONS = ["CZ", "DE", "SK"] as const;
export type LateInterestJurisdiction =
  (typeof LATE_INTEREST_JURISDICTIONS)[number];

/**
 * Who owes whom. `commercial`: an obligation between businesses (in Slovakia,
 * one the Commercial Code governs; in Germany, a claim to payment for goods or
 * services with no consumer on either side); `consumer`: the debtor is a
 * consumer; `civil`: any other obligation.
 */
export const LATE_INTEREST_RELATIONSHIPS = [
  "commercial",
  "civil",
  "consumer",
] as const;
export type LateInterestRelationship =
  (typeof LATE_INTEREST_RELATIONSHIPS)[number];

/** The day whose reference rate sets the interest rate. */
type RateBasis =
  /** CZ: the first day of the calendar half-year the default began in, fixed for the whole default. */
  | "half-year-of-default-start"
  /** SK: the first day of default, fixed for the whole default. */
  | "default-start"
  /** DE and SK commercial: the first day of each calendar half-year of the default, for that half-year. */
  | "each-half-year";

export type ProvisionSpec = {
  country: CalculatorCountry;
  act: { collection: string; year: string; number: string };
  section: string;
  citation: string;
  role: CalculatorProvisionRole;
};

export type InterestOptionRule = {
  /** `statutory` where the law sets one rate; the creditor's choice otherwise. */
  id: "statutory" | "half-yearly" | "fixed";
  series: ReferenceRateSeriesId;
  basis: RateBasis;
  /** Percentage points added to the reference rate. */
  marginPercent: string;
  provisions: readonly ProvisionSpec[];
};

/** Which part of the debt a partial payment settles first. */
export type PaymentOrder = "interest-first" | "principal-first";

export type LateInterestRegime = {
  /** The first default day these rules govern; earlier defaults are refused. */
  coveredFrom: string;
  /**
   * The rules govern only obligations that arose on or after this day; the
   * answer states it as an assumption, since the input carries no such date.
   */
  obligationFrom: string;
  /**
   * Whether a year's rate is spread over 365 days in every year, or over the
   * days of the calendar year. No German statute settles it; 366 days in a
   * leap year is the usual count there.
   */
  yearBasis: "365-days" | "calendar-year";
  entitlement: readonly ProvisionSpec[];
  options: readonly [InterestOptionRule, ...InterestOptionRule[]];
  paymentOrder: (paymentDate: string) => {
    order: PaymentOrder;
    provision: ProvisionSpec;
  };
  /** A fixed sum owed for the default itself, or null where none is applied. */
  lumpSum: {
    amount: string;
    currency: string;
    provision: ProvisionSpec;
  } | null;
};

const CZ_CIVIL_CODE = { collection: "Sb.", year: "2012", number: "89" };
const CZ_RATE_DECREE = { collection: "Sb.", year: "2013", number: "351" };
const SK_CIVIL_CODE = { collection: "Zb.", year: "1964", number: "40" };
const SK_COMMERCIAL_CODE = { collection: "Zb.", year: "1991", number: "513" };
const SK_CIVIL_RATE_DECREE = {
  collection: "Z. z.",
  year: "1995",
  number: "87",
};
const SK_COMMERCIAL_RATE_DECREE = {
  collection: "Z. z.",
  year: "2013",
  number: "21",
};

const cz = (
  act: ProvisionSpec["act"],
  section: string,
  citation: string,
  role: CalculatorProvisionRole,
): ProvisionSpec => ({ country: "CZE", act, section, citation, role });

const sk = (
  act: ProvisionSpec["act"],
  section: string,
  citation: string,
  role: CalculatorProvisionRole,
): ProvisionSpec => ({ country: "SVK", act, section, citation, role });

// § 1932 odst. 2 OZ reads as the consumer rule from 1 July 2021; before that
// a consumer's payment followed odst. 1 like any other.
const CZ_CONSUMER_PRINCIPAL_FIRST_FROM = "2021-07-01";

const CZ_INTEREST_FIRST = cz(
  CZ_CIVIL_CODE,
  "§ 1932 odst. 1",
  "§ 1932 odst. 1 zákona č. 89/2012 Sb., občanský zákoník",
  "payment-allocation",
);
const CZ_CONSUMER_PRINCIPAL_FIRST = cz(
  CZ_CIVIL_CODE,
  "§ 1932 odst. 2",
  "§ 1932 odst. 2 zákona č. 89/2012 Sb., občanský zákoník",
  "payment-allocation",
);

const czRegime = (
  relationship: LateInterestRelationship,
): LateInterestRegime => ({
  // nařízení vlády č. 351/2013 Sb. applies from 1 January 2014, together with
  // the Civil Code (§ 3028 odst. 3 OZ keeps older obligations on older law).
  coveredFrom: "2014-01-01",
  obligationFrom: "2014-01-01",
  yearBasis: "365-days",
  entitlement: [
    cz(
      CZ_CIVIL_CODE,
      "§ 1970",
      "§ 1970 zákona č. 89/2012 Sb., občanský zákoník",
      "entitlement",
    ),
  ],
  options: [
    {
      id: "statutory",
      series: "cz-cnb-repo",
      basis: "half-year-of-default-start",
      marginPercent: "8",
      provisions: [
        cz(CZ_RATE_DECREE, "§ 2", "§ 2 nařízení vlády č. 351/2013 Sb.", "rate"),
      ],
    },
  ],
  lumpSum: null,
  paymentOrder: (paymentDate) =>
    relationship === "consumer" &&
    paymentDate >= CZ_CONSUMER_PRINCIPAL_FIRST_FROM
      ? { order: "principal-first", provision: CZ_CONSUMER_PRINCIPAL_FIRST }
      : { order: "interest-first", provision: CZ_INTEREST_FIRST },
});

const SK_CIVIL_REGIME: LateInterestRegime = {
  // § 10c nariadenia vlády č. 87/1995 Z. z.: an obligation that arose before
  // 1 February 2013 keeps the rules in force on 31 January 2013.
  coveredFrom: "2013-02-01",
  obligationFrom: "2013-02-01",
  yearBasis: "365-days",
  entitlement: [
    sk(
      SK_CIVIL_CODE,
      "§ 517 ods. 2",
      "§ 517 ods. 2 zákona č. 40/1964 Zb., Občiansky zákonník",
      "entitlement",
    ),
  ],
  options: [
    {
      id: "statutory",
      series: "ecb-mro",
      basis: "default-start",
      marginPercent: "5",
      provisions: [
        sk(
          SK_CIVIL_RATE_DECREE,
          "§ 3",
          "§ 3 nariadenia vlády č. 87/1995 Z. z.",
          "rate",
        ),
      ],
    },
  ],
  lumpSum: null,
  paymentOrder: () => ({
    order: "principal-first",
    provision: sk(
      SK_CIVIL_CODE,
      "§ 566 ods. 2",
      "§ 566 ods. 2 zákona č. 40/1964 Zb., Občiansky zákonník",
      "payment-allocation",
    ),
  }),
};

const SK_COMMERCIAL_ENTITLEMENT = sk(
  SK_COMMERCIAL_CODE,
  "§ 369 ods. 2",
  "§ 369 ods. 2 zákona č. 513/1991 Zb., Obchodný zákonník",
  "entitlement",
);

const SK_COMMERCIAL_REGIME: LateInterestRegime = {
  // § 3a nariadenia vlády č. 21/2013 Z. z.: a default that began before
  // 1 January 2015 keeps the rules in force until 31 December 2014; § 3 keeps
  // obligations that arose before 1 February 2013 on the civil rules.
  coveredFrom: "2015-01-01",
  obligationFrom: "2013-02-01",
  yearBasis: "365-days",
  entitlement: [SK_COMMERCIAL_ENTITLEMENT],
  options: [
    {
      id: "half-yearly",
      series: "ecb-mro",
      basis: "each-half-year",
      marginPercent: "8",
      provisions: [
        sk(
          SK_COMMERCIAL_RATE_DECREE,
          "§ 1 ods. 1",
          "§ 1 ods. 1 nariadenia vlády č. 21/2013 Z. z.",
          "rate",
        ),
        sk(
          SK_COMMERCIAL_RATE_DECREE,
          "§ 1 ods. 3",
          "§ 1 ods. 3 nariadenia vlády č. 21/2013 Z. z.",
          "rate",
        ),
      ],
    },
    {
      id: "fixed",
      series: "ecb-mro",
      basis: "default-start",
      marginPercent: "9",
      provisions: [
        sk(
          SK_COMMERCIAL_RATE_DECREE,
          "§ 1 ods. 2",
          "§ 1 ods. 2 nariadenia vlády č. 21/2013 Z. z.",
          "rate",
        ),
      ],
    },
  ],
  lumpSum: null,
  paymentOrder: () => ({
    order: "interest-first",
    provision: sk(
      SK_COMMERCIAL_CODE,
      "§ 330 ods. 2",
      "§ 330 ods. 2 zákona č. 513/1991 Zb., Obchodný zákonník",
      "payment-allocation",
    ),
  }),
};

const DE_CIVIL_CODE = { collection: "BGBl. I", year: "2002", number: "42" };

const de = (section: string, role: CalculatorProvisionRole): ProvisionSpec => ({
  country: "DEU",
  // The code's promulgation of 2 January 2002, cited by its gazette page.
  act: DE_CIVIL_CODE,
  section,
  citation: `${section} BGB`,
  role,
});

const deRegime = (
  relationship: LateInterestRelationship,
): LateInterestRegime => ({
  // Art. 229 § 34 EGBGB: the nine-point rate governs obligations that arose
  // after 28 July 2014. The five-point rate dates from 1 January 2002
  // (Art. 229 § 5 EGBGB), and the published base rate from 1 July 2002.
  ...(relationship === "commercial"
    ? { coveredFrom: "2014-07-29", obligationFrom: "2014-07-29" }
    : { coveredFrom: "2002-07-01", obligationFrom: "2002-01-01" }),
  yearBasis: "calendar-year",
  entitlement: [de("§ 288 Abs. 1 Satz 1", "entitlement")],
  options: [
    {
      id: "statutory",
      series: "de-bundesbank-base",
      basis: "each-half-year",
      marginPercent: relationship === "commercial" ? "9" : "5",
      provisions: [
        relationship === "commercial"
          ? de("§ 288 Abs. 2", "rate")
          : de("§ 288 Abs. 1 Satz 2", "rate"),
        de("§ 247 Abs. 1", "rate"),
      ],
    },
  ],
  // Owed by a debtor who is not a consumer, on a claim to payment for goods or
  // services: the same claims the nine-point rate covers.
  lumpSum:
    relationship === "commercial"
      ? {
          amount: "40.00",
          currency: "EUR",
          provision: de("§ 288 Abs. 5 Satz 1", "entitlement"),
        }
      : null,
  paymentOrder: () => ({
    order: "interest-first",
    provision: de("§ 367 Abs. 1", "payment-allocation"),
  }),
});

/**
 * The regime for a jurisdiction and relationship. A Slovak consumer contract
 * is governed by the Civil Code first (§ 52 ods. 2 Občianskeho zákonníka), so a consumer
 * debtor takes the civil rules.
 */
export const LATE_INTEREST_REGIMES = {
  CZ: {
    commercial: czRegime("commercial"),
    civil: czRegime("civil"),
    consumer: czRegime("consumer"),
  },
  DE: {
    commercial: deRegime("commercial"),
    civil: deRegime("civil"),
    consumer: deRegime("consumer"),
  },
  SK: {
    commercial: SK_COMMERCIAL_REGIME,
    civil: SK_CIVIL_REGIME,
    consumer: SK_CIVIL_REGIME,
  },
} as const satisfies Record<
  LateInterestJurisdiction,
  Record<LateInterestRelationship, LateInterestRegime>
>;
