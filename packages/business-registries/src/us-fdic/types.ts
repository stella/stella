export type FdicHistoryEvent = {
  transactionNumber: string;
  changeCode: number;
  description: string | null;
  effectiveDate: string | null;
  certificate: string | null;
  acquiringCertificate: string | null;
  outgoingCertificate: string | null;
};

export type FdicHistory =
  | { status: "ok"; total: number; events: FdicHistoryEvent[] }
  | { status: "not-registered" }
  | { status: "unavailable" };

export type FdicInstitution = {
  certificate: string;
  name: string;
  legalForm: null;
  address: {
    line1: string | null;
    line2: null;
    postalCode: string | null;
    city: string | null;
    region: string | null;
    country: string;
    textAddress: string | null;
  } | null;
  registryUrl: string;
  status: "active" | "inactive" | "unknown";
  regulator?:
    | { status: "ok"; code: string }
    | { status: "not-covered" }
    | { status: "unavailable" };
  history?: FdicHistory;
};
