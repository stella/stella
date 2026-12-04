import type { AresRzpEnrichment } from "./rzp.js";
import type { AresSource } from "./sources.js";

// ---------------------------------------------------------------------------
// Raw ARES API response types (RES register)
// ---------------------------------------------------------------------------

/** Address object as returned by ARES API. */
export type AresRawAddress = {
  kodStatu?: string;
  nazevStatu?: string;
  nazevObce?: string;
  nazevMestskehoObvodu?: string;
  nazevCastiObce?: string;
  nazevUlice?: string;
  cisloDomovni?: number | null;
  cisloOrientacni?: number | null;
  cisloOrientacniPismeno?: string;
  psc?: number | null;
  pscTxt?: string;
  textovaAdresa?: string;
  nazevOkresu?: string;
  nazevKraje?: string;
};

/** Single record within the RES endpoint response. */
export type AresResRecord = {
  ico: string;
  obchodniJmeno: string;
  sidlo?: AresRawAddress;
  pravniForma?: string;
  datumVzniku?: string;
  datumZapisu?: string;
  datumAktualizace?: string;
  czNace?: string[];
  czNacePrevazujici?: string;
  primarniZaznam: boolean;
  statistickeUdaje?: {
    kategorieZamestnancu?: string;
    klasifikaceEkonomickychCinnosti?: {
      kodNace?: string;
    };
  };
};

/** Top-level response from the RES endpoint. */
export type AresResResponse = {
  icoId: string;
  zaznamy: AresResRecord[];
};

// ---------------------------------------------------------------------------
// Raw ARES API response types (basic subject record across all sources)
// ---------------------------------------------------------------------------

/** One source register's view in a basic subject record (`dalsiUdaje`). */
export type AresSubjectSourceDetail = {
  pravniForma?: string;
  pravniFormaRos?: string;
  datovyZdroj?: string;
};

/**
 * Basic subject record (`/ekonomicke-subjekty/{ico}`). This is the record
 * kind the name search lists, aggregated over every source register, so it
 * also covers subjects RES does not hold (for example trusts in ROS).
 */
export type AresSubjectRecord = (
  | { ico: string; icoId?: string }
  // ARES may send `ico: null` beside a valid `icoId`.
  | { ico?: null; icoId: string }
) & {
  obchodniJmeno: string;
  sidlo?: AresRawAddress;
  pravniForma?: string;
  pravniFormaRos?: string;
  datumVzniku?: string;
  datumZaniku?: string;
  czNace?: string[];
  primarniZdroj?: string;
  /** Source code to state code (`stavZdrojeRos: "AKTIVNI"`, ...). */
  seznamRegistraci?: Record<string, string>;
  dalsiUdaje?: AresSubjectSourceDetail[];
};

// ---------------------------------------------------------------------------
// Raw ARES API response types (VR register)
// ---------------------------------------------------------------------------

/** Address entry in VR records (has validity dates). */
type AresVrAddressEntry = {
  adresa?: AresRawAddress;
  datumZapisu?: string;
  datumVymazu?: string;
};

/** Company name entry with validity dates. */
type AresVrNameEntry = {
  hodnota: string;
  datumZapisu?: string;
  datumVymazu?: string;
};

/** Spis. značka (court file reference). */
export type AresVrSpisZn = {
  soud?: string;
  oddil?: string;
  /** ARES serializes the insert number as a JSON number. */
  vlozka?: string | number;
  datumZapisu?: string;
  datumVymazu?: string;
};

/** Capital/deposit value. */
type AresVrDeposit = {
  hodnota?: string;
  typObnos?: string;
};

/** Share capital entry. */
type AresVrShareCapital = {
  vklad?: AresVrDeposit;
  datumZapisu?: string;
  datumVymazu?: string;
};

/** Legal form entry with validity dates. */
type AresVrLegalFormEntry = {
  hodnota?: string;
  datumZapisu?: string;
  datumVymazu?: string;
};

/** Physical person in VR data. */
type AresVrPhysicalPerson = {
  jmeno?: string;
  prijmeni?: string;
  titulPredJmenem?: string;
  titulZaJmenem?: string;
  datumNarozeni?: string;
  statniObcanstvi?: string;
};

/** Legal entity in VR data. */
type AresVrLegalEntity = {
  obchodniJmeno?: string;
  ico?: string;
  adresa?: AresRawAddress;
};

/** Individual member of a statutory body. */
export type AresVrBodyMember = {
  fyzickaOsoba?: AresVrPhysicalPerson;
  pravnickaOsoba?: AresVrLegalEntity;
  osoba?: {
    fyzickaOsoba?: AresVrPhysicalPerson;
    pravnickaOsoba?: AresVrLegalEntity;
    nazevAngazma?: string;
  };
  clenstvi?: {
    clenstvi?: {
      vznikClenstvi?: string;
      zanikClenstvi?: string;
    };
    funkce?: {
      nazev?: string;
    };
  };
  nazevAngazma?: string;
  datumVymazu?: string;
  adresa?: AresRawAddress;
};

/** Statutory body (e.g. board of directors). */
export type AresVrStatutoryBody = {
  nazevOrganu?: string;
  clenoveOrganu?: AresVrBodyMember[];
  zpusobJednani?: { hodnota?: string; datumVymazu?: string }[];
  datumVymazu?: string;
};

/** Primary record from the VR endpoint. */
export type AresVrPrimaryRecord = {
  obchodniJmeno?: AresVrNameEntry[];
  ico?: { hodnota?: string }[];
  adresy?: AresVrAddressEntry[];
  pravniForma?: AresVrLegalFormEntry[] | string;
  spisovaZnacka?: AresVrSpisZn[];
  zakladniKapital?: AresVrShareCapital[];
  statutarniOrgany?: AresVrStatutoryBody[];
  ostatniOrgany?: AresVrStatutoryBody[];
  datumVzniku?: { hodnota?: string }[];
  datumZapisu?: string;
  primarniZaznam: boolean;
};

/** Top-level response from the VR endpoint. */
export type AresVrResponse = {
  icoId: string;
  zaznamy: AresVrPrimaryRecord[];
  stavSubjektu?: string;
  datumAktualizace?: string;
};

// ---------------------------------------------------------------------------
// Raw ARES search response
// ---------------------------------------------------------------------------

/** Single entry in a name-search response. */
export type AresSearchEntry = {
  ico?: string;
  obchodniJmeno: string;
  sidlo?: AresRawAddress;
  pravniForma?: string;
};

/** Top-level response from the search endpoint. */
export type AresSearchResponse = {
  pocetCelkem: number;
  ekonomickeSubjekty: AresSearchEntry[];
};

// ---------------------------------------------------------------------------
// Raw ARES code list response
// ---------------------------------------------------------------------------

export type AresCodeListItem = {
  kod: string;
  nazev?: { nazev?: string }[];
  platnostOd?: string;
  platnostDo?: string;
};

export type AresCodeListResponse = {
  pocetCelkem: number;
  ciselniky?: {
    polozkyCiselniku?: AresCodeListItem[];
  }[];
};

// ---------------------------------------------------------------------------
// Domain output types
// ---------------------------------------------------------------------------

export type AresAddress = {
  street: string | null;
  houseNumber: string | null;
  orientationNumber: string | null;
  orientationLetter: string | null;
  municipalityPart: string | null;
  municipality: string | null;
  postalCode: string | null;
  district: string | null;
  country: string | null;
  textAddress: string | null;
};

export type AresCourtFile = {
  court: string;
  section: string;
  insert: string;
};

export type AresBodyMember = {
  name: string;
  role: string | null;
  address: string | null;
  since: string | null;
};

export type AresStatutoryBody = {
  organName: string;
  members: AresBodyMember[];
};

export type AresCompany = {
  ico: string;
  name: string;
  legalForm: string | null;
  address: AresAddress | null;
  dateEstablished: string | null;
  /** Dissolution date from the basic subject record; RES records carry none. */
  dateDissolved: string | null;
  dateRegistered: string | null;
  czNace: string[];
  registryUrl: string;
  /**
   * The source register the base record was read from: `res` for the RES
   * record, otherwise the primary source of the basic subject record (for
   * example `ros` for a trust). `null` when ARES names a source this
   * adapter does not know.
   */
  source: AresSource | null;
  status: string | null;
  // VR-enriched fields (null when entity is not in commercial register)
  courtFile: AresCourtFile | null;
  shareCapital: string | null;
  statutoryBodies: AresStatutoryBody[];
  actingClause: string | null;
  /** Availability and data of optional trade-register (RŽP) enrichment. */
  rzp: AresRzpEnrichment;
  /** Availability of optional commercial-register (VR) enrichment. */
  vrEnrichmentStatus:
    "complete" | "not_found" | "unavailable" | "not_requested";
};

export type AresSearchResult = {
  ico: string;
  name: string;
  address: string | null;
};

// ---------------------------------------------------------------------------
// ARES error response shape
// ---------------------------------------------------------------------------

export type AresErrorResponse = {
  kod?: string;
  subKod?: string;
  popis?: string;
};
