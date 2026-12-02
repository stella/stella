import {
  hasOptionalString,
  isOptionalArrayOf,
  isRecord,
} from "../shared/guards.js";

type RzpPeriod = {
  platnostOd?: string;
  platnostDo?: string;
};

type RzpActivity = RzpPeriod & { oborNazev?: string };
type RzpRepresentative = RzpPeriod & { jmeno?: string; prijmeni?: string };
type RzpSuspension = RzpPeriod & { rozsahPozastaveni?: string };

type RzpEstablishment = RzpPeriod & {
  icp?: number;
  nazev?: string;
  sidloProvozovny?: { textovaAdresa?: string };
  umisteniProvozovny?: string;
  oboryCinnosti?: RzpActivity[];
  pozastaveniProvozovny?: RzpSuspension[];
};

type RzpLicence = {
  predmetPodnikani?: string;
  druhZivnosti?: string;
  datumVzniku?: string;
  datumZaniku?: string;
  platnostDo?: string;
  oboryCinnosti?: RzpActivity[];
  preruseniZivnosti?: RzpPeriod[];
  pozastaveniZivnosti?: RzpSuspension[];
  odpovedniZastupci?: RzpRepresentative[];
  provozovny?: RzpEstablishment[];
};

type RzpResponse = {
  icoId: string;
  zaznamy: { primarniZaznam: boolean; zivnosti?: RzpLicence[] }[];
};

const isPeriod = (
  value: unknown,
): value is Record<string, unknown> & RzpPeriod =>
  isRecord(value) &&
  hasOptionalString(value, "platnostOd") &&
  hasOptionalString(value, "platnostDo");

const isActivity = (value: unknown): boolean =>
  isPeriod(value) && hasOptionalString(value, "oborNazev");

const isRepresentative = (value: unknown): boolean =>
  isPeriod(value) &&
  hasOptionalString(value, "jmeno") &&
  hasOptionalString(value, "prijmeni");

const isSuspension = (value: unknown): boolean =>
  isPeriod(value) && hasOptionalString(value, "rozsahPozastaveni");

const isEstablishment = (value: unknown): boolean => {
  if (!isPeriod(value)) {
    return false;
  }
  const address = value["sidloProvozovny"];
  return (
    (value["icp"] === undefined || typeof value["icp"] === "number") &&
    (address === undefined ||
      (isRecord(address) && hasOptionalString(address, "textovaAdresa"))) &&
    hasOptionalString(value, "nazev") &&
    hasOptionalString(value, "umisteniProvozovny") &&
    isOptionalArrayOf(value["oboryCinnosti"], isActivity) &&
    isOptionalArrayOf(value["pozastaveniProvozovny"], isSuspension)
  );
};

const isLicence = (value: unknown): boolean =>
  isRecord(value) &&
  [
    "predmetPodnikani",
    "druhZivnosti",
    "datumVzniku",
    "datumZaniku",
    "platnostDo",
  ].every((key) => hasOptionalString(value, key)) &&
  isOptionalArrayOf(value["oboryCinnosti"], isActivity) &&
  isOptionalArrayOf(value["preruseniZivnosti"], isPeriod) &&
  isOptionalArrayOf(value["pozastaveniZivnosti"], isSuspension) &&
  isOptionalArrayOf(value["odpovedniZastupci"], isRepresentative) &&
  isOptionalArrayOf(value["provozovny"], isEstablishment);

export const isRzpResponse = (value: unknown): value is RzpResponse =>
  isRecord(value) &&
  typeof value["icoId"] === "string" &&
  Array.isArray(value["zaznamy"]) &&
  value["zaznamy"].every(
    (record: unknown) =>
      isRecord(record) &&
      typeof record["primarniZaznam"] === "boolean" &&
      isOptionalArrayOf(record["zivnosti"], isLicence),
  );

const parsePeriod = ({ platnostOd, platnostDo }: RzpPeriod) => ({
  validFrom: platnostOd ?? null,
  validTo: platnostDo ?? null,
});

const parseActivity = (raw: RzpActivity) => ({
  ...parsePeriod(raw),
  activity: raw.oborNazev ?? null,
});

const parseSuspension = (raw: RzpSuspension) => ({
  ...parsePeriod(raw),
  scope: raw.rozsahPozastaveni ?? null,
});

const parseEstablishment = (raw: RzpEstablishment) => ({
  ...parsePeriod(raw),
  establishmentId: raw.icp === undefined ? null : String(raw.icp),
  name: raw.nazev ?? null,
  establishmentAddress: raw.sidloProvozovny?.textovaAdresa ?? null,
  location: raw.umisteniProvozovny ?? null,
  activities: raw.oboryCinnosti?.map(parseActivity) ?? [],
  suspensions: raw.pozastaveniProvozovny?.map(parseSuspension) ?? [],
});

const includesDate = ({ platnostOd, platnostDo }: RzpPeriod, date: string) =>
  (platnostOd !== undefined || platnostDo !== undefined) &&
  (platnostOd === undefined || platnostOd <= date) &&
  (platnostDo === undefined || date <= platnostDo);

export const RZP_LICENCE_STATUS = {
  ENDED: "ended",
  PENDING: "pending",
  SUSPENDED: "suspended",
  INTERRUPTED: "interrupted",
  ACTIVE: "active",
  UNKNOWN: "unknown",
} as const;

const licenceStatus = (licence: RzpLicence, date: string) => {
  const { datumZaniku, platnostDo, datumVzniku } = licence;
  if (
    (datumZaniku && datumZaniku <= date) ||
    (platnostDo && platnostDo < date)
  ) {
    return RZP_LICENCE_STATUS.ENDED;
  }
  if (datumVzniku && datumVzniku > date) {
    return RZP_LICENCE_STATUS.PENDING;
  }
  if (
    licence.pozastaveniZivnosti?.some((period) => includesDate(period, date))
  ) {
    return RZP_LICENCE_STATUS.SUSPENDED;
  }
  if (licence.preruseniZivnosti?.some((period) => includesDate(period, date))) {
    return RZP_LICENCE_STATUS.INTERRUPTED;
  }
  return datumVzniku ? RZP_LICENCE_STATUS.ACTIVE : RZP_LICENCE_STATUS.UNKNOWN;
};

type AresLicencePeriod = {
  validFrom: string | null;
  validTo: string | null;
};

type AresLicenceActivity = AresLicencePeriod & {
  activity: string | null;
};

type AresLicenceSuspension = AresLicencePeriod & {
  scope: string | null;
};

type AresLicenceEstablishment = AresLicencePeriod & {
  establishmentId: string | null;
  name: string | null;
  establishmentAddress: string | null;
  location: string | null;
  activities: AresLicenceActivity[];
  suspensions: AresLicenceSuspension[];
};

export type AresTradeLicence = {
  subject: string | null;
  kindCode: string | null;
  status: (typeof RZP_LICENCE_STATUS)[keyof typeof RZP_LICENCE_STATUS];
  startsOn: string | null;
  endsOn: string | null;
  validTo: string | null;
  activities: AresLicenceActivity[];
  interruptions: AresLicencePeriod[];
  suspensions: AresLicenceSuspension[];
  responsibleRepresentatives: (AresLicencePeriod & { name: string | null })[];
  establishments: AresLicenceEstablishment[];
};

const parseLicence = (raw: RzpLicence, date: string): AresTradeLicence => ({
  subject: raw.predmetPodnikani ?? null,
  kindCode: raw.druhZivnosti ?? null,
  status: licenceStatus(raw, date),
  startsOn: raw.datumVzniku ?? null,
  endsOn: raw.datumZaniku ?? null,
  validTo: raw.platnostDo ?? null,
  activities: raw.oboryCinnosti?.map(parseActivity) ?? [],
  interruptions: raw.preruseniZivnosti?.map(parsePeriod) ?? [],
  suspensions: raw.pozastaveniZivnosti?.map(parseSuspension) ?? [],
  responsibleRepresentatives:
    raw.odpovedniZastupci?.map((person) => ({
      ...parsePeriod(person),
      name: [person.jmeno, person.prijmeni].filter(Boolean).join(" ") || null,
    })) ?? [],
  establishments: raw.provozovny?.map(parseEstablishment) ?? [],
});

export type AresRzpEnrichment =
  | { status: "complete"; asOf: string; licences: AresTradeLicence[] }
  | { status: "not_found" | "unavailable" | "not_requested" };

export const parseRzpResponse = (
  response: RzpResponse | null,
  date: string,
): AresRzpEnrichment => {
  const record = response?.zaznamy.find(({ primarniZaznam }) => primarniZaznam);
  if (!record) {
    return { status: "not_found" };
  }
  return {
    status: "complete",
    asOf: date,
    licences:
      record.zivnosti?.map((licence) => parseLicence(licence, date)) ?? [],
  };
};

export const activeAresLicenceSubjects = (
  licences: readonly AresTradeLicence[],
): string[] => [
  ...new Set(
    licences.flatMap(({ status, subject }) =>
      status === RZP_LICENCE_STATUS.ACTIVE && subject ? [subject] : [],
    ),
  ),
];
