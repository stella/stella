import { encodeRegistryComponent } from "../shared/encode-registry-component.js";
import { getAresCourtName } from "./court-names.js";
import {
  type AresSource,
  aresSourceStateKey,
  isAresSourceState,
  parseAresSource,
} from "./sources.js";
import type {
  AresAddress,
  AresBodyMember,
  AresCompany,
  AresCourtFile,
  AresRawAddress,
  AresResRecord,
  AresSearchEntry,
  AresSearchResult,
  AresStatutoryBody,
  AresSubjectRecord,
  AresVrBodyMember,
  AresVrPrimaryRecord,
  AresVrResponse,
  AresVrSpisZn,
  AresVrStatutoryBody,
} from "./types.js";

const ARES_RES_URL = "https://ares.gov.cz/ekonomicke-subjekty?ico=";

const CURRENCIES = new Map([
  ["KORUNY", "Kč"],
  ["EURA", "EUR"],
  ["EUR", "EUR"],
]);

// ---------------------------------------------------------------------------
// Address parsing
// ---------------------------------------------------------------------------

export const parseAddress = (raw: AresRawAddress): AresAddress => ({
  street: raw.nazevUlice ?? null,
  houseNumber:
    raw.cisloDomovni !== null && raw.cisloDomovni !== undefined
      ? String(raw.cisloDomovni)
      : null,
  orientationNumber:
    raw.cisloOrientacni !== null && raw.cisloOrientacni !== undefined
      ? String(raw.cisloOrientacni)
      : null,
  orientationLetter: raw.cisloOrientacniPismeno ?? null,
  municipalityPart: raw.nazevCastiObce ?? null,
  municipality: raw.nazevMestskehoObvodu || raw.nazevObce || null,
  postalCode:
    raw.psc !== null && raw.psc !== undefined
      ? String(raw.psc)
      : (raw.pscTxt ?? null),
  district: raw.nazevOkresu ?? null,
  country: raw.nazevStatu ?? null,
  textAddress: raw.textovaAdresa ?? null,
});

// ---------------------------------------------------------------------------
// RES record → AresCompany (partial, without VR fields)
// ---------------------------------------------------------------------------

export const parseResRecord = (record: AresResRecord): AresCompany => ({
  ico: record.ico,
  name: record.obchodniJmeno,
  legalForm: record.pravniForma ?? null,
  address: record.sidlo ? parseAddress(record.sidlo) : null,
  dateEstablished: record.datumVzniku ?? null,
  dateDissolved: null,
  dateRegistered: record.datumZapisu ?? null,
  czNace: record.czNace ?? [],
  registryUrl: `${ARES_RES_URL}${encodeRegistryComponent(record.ico)}`,
  source: "res",
  status: null,
  courtFile: null,
  shareCapital: null,
  statutoryBodies: [],
  actingClause: null,
  rzp: { status: "not_requested" },
  vrEnrichmentStatus: "not_requested",
});

// ---------------------------------------------------------------------------
// Basic subject record → AresCompany (subjects outside RES)
// ---------------------------------------------------------------------------

const subjectLegalForm = (
  record: AresSubjectRecord,
  source: AresSource | null,
): string | null => {
  if (record.pravniForma) {
    return record.pravniForma;
  }
  if (record.pravniFormaRos) {
    return record.pravniFormaRos;
  }
  const details = record.dalsiUdaje ?? [];
  const primary =
    source === null
      ? undefined
      : details.find((entry) => parseAresSource(entry.datovyZdroj) === source);
  for (const entry of primary ? [primary, ...details] : details) {
    // An empty `pravniForma` must not hide the ROS code.
    const code = entry.pravniForma || entry.pravniFormaRos;
    if (code) {
      return code;
    }
  }
  return null;
};

const subjectSourceState = (
  record: AresSubjectRecord,
  source: AresSource | null,
): string | null => {
  if (source === null) {
    return null;
  }
  const state = record.seznamRegistraci?.[aresSourceStateKey(source)];
  return isAresSourceState(state) ? state : null;
};

/** IČO of a basic subject record (`ico`, or `icoId` when only that is set). */
export const aresSubjectIco = (record: AresSubjectRecord): string =>
  record.ico ?? record.icoId;

export const parseSubjectRecord = (record: AresSubjectRecord): AresCompany => {
  const source = parseAresSource(record.primarniZdroj);
  const ico = aresSubjectIco(record);
  return {
    ico,
    name: record.obchodniJmeno,
    legalForm: subjectLegalForm(record, source),
    address: record.sidlo ? parseAddress(record.sidlo) : null,
    dateEstablished: record.datumVzniku ?? null,
    dateDissolved: record.datumZaniku ?? null,
    dateRegistered: null,
    czNace: record.czNace ?? [],
    registryUrl: `${ARES_RES_URL}${encodeRegistryComponent(ico)}`,
    source,
    status: subjectSourceState(record, source),
    courtFile: null,
    shareCapital: null,
    statutoryBodies: [],
    actingClause: null,
    vrEnrichmentStatus: "not_requested",
    rzp: { status: "not_requested" },
  };
};

// ---------------------------------------------------------------------------
// VR helpers
// ---------------------------------------------------------------------------

/** Find the most recent non-deleted entry from a list with validity dates. */
const findCurrentEntry = <T extends { datumVymazu?: string }>(
  entries: T[] | undefined,
): T | undefined => entries?.find((e) => !e.datumVymazu);

/** Extract court file reference from VR data. */
const parseCourtFile = (
  entries: AresVrSpisZn[] | undefined,
): AresCourtFile | null => {
  const entry = findCurrentEntry(entries);
  const insert = entry?.vlozka;
  if (!entry?.soud || !entry.oddil || insert === undefined || insert === "") {
    return null;
  }
  return {
    court: getAresCourtName(entry.soud),
    section: entry.oddil,
    insert: String(insert),
  };
};

/** Format VR decimals without losing precision or fractional capital. */
const formatMoney = (
  value: string | undefined,
  currency: string | undefined,
): string | null => {
  if (!value) {
    return null;
  }
  const currencyStr = currency ? (CURRENCIES.get(currency) ?? currency) : "";
  const match = /^(?<whole>\d+)(?:[;.](?<fraction>\d+))?$/u.exec(value);
  const whole = match?.groups?.["whole"];
  if (whole === undefined) {
    return `${value} ${currencyStr}`.trim();
  }
  const fraction = match?.groups?.["fraction"];
  const formatted = BigInt(whole)
    .toLocaleString("cs-CZ")
    .replace(/\u00a0/gu, " ");
  const decimal = fraction && /[1-9]/u.test(fraction) ? fraction : "-";
  return `${formatted},${decimal} ${currencyStr}`.trim();
};

/** Extract share capital from VR data. */
const parseShareCapital = (
  entries: AresVrPrimaryRecord["zakladniKapital"],
): string | null => {
  if (!entries) {
    return null;
  }
  for (const entry of entries) {
    if (entry.datumVymazu) {
      continue;
    }
    const deposit = entry.vklad;
    if (!deposit?.hodnota) {
      continue;
    }
    return formatMoney(deposit.hodnota, deposit.typObnos);
  }
  return null;
};

/** Build full name from a VR physical person. */
const buildPersonName = (member: AresVrBodyMember): string | null => {
  const person = member.fyzickaOsoba ?? member.osoba?.fyzickaOsoba;
  if (person) {
    const parts = [
      person.titulPredJmenem?.trim(),
      person.jmeno,
      person.prijmeni,
      person.titulZaJmenem?.trim(),
    ].filter(Boolean);
    return parts.length > 0 ? parts.join(" ") : null;
  }
  const entity = member.pravnickaOsoba ?? member.osoba?.pravnickaOsoba;
  if (entity?.obchodniJmeno) {
    return entity.obchodniJmeno;
  }
  return null;
};

/** Extract member address as text. */
const buildMemberAddress = (member: AresVrBodyMember): string | null => {
  const addr =
    member.adresa ??
    member.pravnickaOsoba?.adresa ??
    member.osoba?.pravnickaOsoba?.adresa;
  if (addr?.textovaAdresa) {
    return addr.textovaAdresa;
  }
  return null;
};

/** Extract all statutory bodies and their members from VR data. */
const parseStatutoryBodies = (
  bodies: AresVrStatutoryBody[] | undefined,
): AresStatutoryBody[] => {
  if (!bodies) {
    return [];
  }
  const result: AresStatutoryBody[] = [];

  for (const body of bodies) {
    if (body.datumVymazu) {
      continue;
    }
    const organName = body.nazevOrganu ?? "Statutární orgán";
    const members: AresBodyMember[] = [];

    for (const member of body.clenoveOrganu ?? []) {
      if (member.datumVymazu) {
        continue;
      }
      const name = buildPersonName(member);
      if (!name) {
        continue;
      }

      const role =
        member.clenstvi?.funkce?.nazev ??
        member.osoba?.nazevAngazma ??
        member.nazevAngazma ??
        null;

      const since = member.clenstvi?.clenstvi?.vznikClenstvi ?? null;

      members.push({
        name,
        role,
        address: buildMemberAddress(member),
        since,
      });
    }

    if (members.length > 0) {
      result.push({ organName, members });
    }
  }

  return result;
};

/** Extract the acting clause from VR data. */
const parseActingClause = (
  bodies: AresVrStatutoryBody[] | undefined,
): string | null => {
  if (!bodies) {
    return null;
  }
  const parts: string[] = [];
  for (const body of bodies) {
    if (body.datumVymazu) {
      continue;
    }
    for (const entry of body.zpusobJednani ?? []) {
      if (entry.datumVymazu) {
        continue;
      }
      if (entry.hodnota) {
        parts.push(entry.hodnota.replace(/[\t ]+/gu, " ").trim());
      }
    }
  }
  return parts.length > 0 ? parts.join("\n\n").trim() : null;
};

// ---------------------------------------------------------------------------
// Merge RES + VR into AresCompany
// ---------------------------------------------------------------------------

/** Enrich a RES-based AresCompany with data from the VR register. */
export const enrichWithVr = (
  company: AresCompany,
  vrResponse: AresVrResponse,
): AresCompany => {
  const primary = vrResponse.zaznamy.find((z) => z.primarniZaznam);
  if (!primary) {
    return { ...company, vrEnrichmentStatus: "not_found" };
  }

  // Prefer VR address if available (usually more detailed)
  const currentVrAddress = findCurrentEntry(primary.adresy);
  const address = currentVrAddress?.adresa
    ? parseAddress(currentVrAddress.adresa)
    : company.address;

  // Company name from VR (most recent, non-deleted)
  const currentName = findCurrentEntry(primary.obchodniJmeno);
  const name = currentName?.hodnota ?? company.name;

  // Date established from VR
  const vrDateEstablished =
    primary.datumVzniku?.at(0)?.hodnota ?? company.dateEstablished;

  // All statutory bodies (statutarni + ostatni)
  const allBodies = [
    ...(primary.statutarniOrgany ?? []),
    ...(primary.ostatniOrgany ?? []),
  ];

  return {
    ...company,
    name,
    address,
    dateEstablished: vrDateEstablished,
    dateRegistered: primary.datumZapisu ?? company.dateRegistered,
    status: vrResponse.stavSubjektu ?? company.status,
    courtFile: parseCourtFile(primary.spisovaZnacka),
    shareCapital: parseShareCapital(primary.zakladniKapital),
    statutoryBodies: parseStatutoryBodies(allBodies),
    actingClause: parseActingClause(primary.statutarniOrgany),
    vrEnrichmentStatus: "complete",
  };
};

// ---------------------------------------------------------------------------
// Search result parsing
// ---------------------------------------------------------------------------

export const parseSearchEntry = (entry: AresSearchEntry): AresSearchResult => ({
  ico: entry.ico ?? "",
  name: entry.obchodniJmeno,
  address: entry.sidlo?.textovaAdresa ?? null,
});
