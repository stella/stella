import type { ClaimNumber } from "@/api/lib/payment-orders/german-eda/claim-catalogue";
import type { PaymentOrderCourt } from "@/api/lib/payment-orders/german-eda/courts";

/**
 * What a law firm files for payment orders under §§ 688 ff. ZPO. Amounts and
 * rates are decimals, dates YYYY-MM-DD.
 *
 * Not covered, and so not expressible here: addresses abroad, associations
 * of flat owners as a party, NATO forces, legal aid, exemption from court
 * fees, and the bill, cheque and deed procedures.
 */
export type PaymentOrderFileRequest = {
  /** The firm's participant number (Kennziffer), issued by a court. */
  lawyerNumber: string;
  /** The day the file is made. */
  createdOn: string;
  /** Six capitals or digits; the court refuses a repeat within two weeks. */
  fileName: string;
  software?: { name: string; version: string };
  applications: readonly PaymentOrderApplication[];
};

export type PaymentOrderApplication = {
  court: PaymentOrderCourt;
  /** The firm's reference, repeated in every message of the court. */
  reference: string;
  claimants:
    | { kind: "registered"; number: string }
    | { kind: "listed"; parties: readonly PaymentOrderParty[] };
  respondents: readonly PaymentOrderRespondent[];
  jointDebtors: boolean;
  lawyer: {
    /** The day of the unconditional mandate for the payment order. */
    mandateDate: string;
    vat: "charged" | "not-charged";
    claimantDeductsInputTax: boolean;
    /** The part of the pre-litigation fee credited on Nr. 3305 VV RVG. */
    creditedFee?: string;
    /** Declares especially extensive or difficult work. */
    declaresExtensiveWork: boolean;
  };
  bankAccount?: { holder: "claimant" | "lawyer"; iban: string; bic?: string };
  claims: readonly PaymentOrderClaim[];
  /** Interest the claimant already calculated, as one sum. */
  calculatedInterest?: {
    amount: string;
    from: string;
    until: string;
    highestRate?: string;
  };
  /** Whether each claim waits on a performance, and that it was rendered. */
  counterPerformance: "rendered" | "not-owed" | "differs-by-claim";
  /** Asks for the dispute to go to the trial court if the debtor objects. */
  litigationOnObjection: boolean;
  /** The claimant's own expenses for this application. */
  expenses?: {
    formsAndPostage?: string;
    other?: { amount: string; reason: string };
  };
  ancillaryClaims?: {
    reminders?: AncillaryClaim;
    enquiries?: AncillaryClaim;
    returnedDebit?: AncillaryClaim;
    collection?: AncillaryClaim;
    /** Nr. 2300 VV RVG in full, with expenses and VAT, before any credit. */
    lawyerFee?: AncillaryClaim & { value?: string };
    others?: readonly (AncillaryClaim & { reason: string })[];
  };
};

export type PaymentOrderAddress = {
  street: string;
  postalCode: string;
  city: string;
};

type Representative = {
  /** `Geschäftsführer`; for a GmbH & Co. KG first the general partner. */
  role: string;
  name: string;
  address?: PaymentOrderAddress;
};

export type PaymentOrderParty = PaymentOrderAddress & {
  representatives: readonly Representative[];
} & (
    | {
        kind: "person";
        salutation: "neutral" | "mr" | "ms";
        firstName: string;
        lastName: string;
      }
    | { kind: "sole-trader"; name: string }
    | { kind: "gmbh-co-kg"; name: string }
    | { kind: "company"; legalForm: string; name: string }
  );

export type PaymentOrderRespondent = PaymentOrderParty & {
  /** The court that would hear the dispute. */
  trialCourt: {
    kind:
      | "local-court"
      | "regional-court"
      | "regional-court-commercial"
      | "family-court"
      | "social-court";
    postalCode: string;
    city: string;
  };
};

export type PaymentOrderInterest = {
  rate: { kind: "fixed" | "above-base-rate"; percent: string };
  /** Omitted: from service of the payment order. */
  from?: string;
  until?: string;
};

export type AncillaryClaim = {
  amount: string;
  interest?: PaymentOrderInterest;
};

type ClaimDetails = {
  amount: string;
  from?: string;
  until?: string;
  /** Interest running on this claim; `amount` when on a part of it only. */
  interest: readonly (PaymentOrderInterest & { amount?: string })[];
  assignment?: {
    date: string;
    formerCreditor: string;
    postalCode: string;
    city: string;
  };
  consumerCredit?: { contractDate: string; initialEffectiveRate: string };
};

export type CatalogueClaim = ClaimDetails & {
  kind: "catalogue";
  number: ClaimNumber;
  /** What identifies the claim: `Rechnung`. */
  description: string;
  /** Its invoice, account or customer number. */
  documentNumber?: string;
  premises?: { postalCode: string; city: string; street?: string };
  /** Without the ending `-vertrag`: `Kauf`, `Werk`. */
  contractType?: string;
};

export type PaymentOrderClaim =
  CatalogueClaim | (ClaimDetails & { kind: "other"; description: string });
