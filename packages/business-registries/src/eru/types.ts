// ---------------------------------------------------------------------------
// Czech Energy Regulatory Office (Energetický regulační úřad, ERÚ) licence
// register: https://licence.eru.gov.cz/
//
// The register is a server-rendered site. A filtered list row carries the
// licence number, holder name and seat, and the licence status; the licence
// detail page carries the holder, the licence particulars, the installed
// capacity totals and the licensed facilities. The register states that the
// extract is informational only ("Tento výpis má pouze informativní
// charakter"), so every value here is that informational extract.
// ---------------------------------------------------------------------------

/** Licence types (`Předmět podnikání`) as the register names them. */
export const ERU_LICENCE_TYPES = {
  "11": "výroba elektřiny",
  "12": "distribuce elektřiny",
  "13": "přenos elektřiny",
  "14": "obchod s elektřinou",
  "17": "ukládání elektřiny",
  "21": "výroba plynu",
  "22": "distribuce plynu",
  "23": "přeprava plynu",
  "24": "obchod s plynem",
  "25": "uskladňování plynu",
  "31": "výroba tepelné energie",
  "32": "rozvod tepelné energie",
} as const;

export type EruLicenceTypeCode = keyof typeof ERU_LICENCE_TYPES;

export type EruLicenceType = {
  code: EruLicenceTypeCode;
  name: (typeof ERU_LICENCE_TYPES)[EruLicenceTypeCode];
};

/** Filter spellings of the licence types for agent and API inputs. */
export const ERU_LICENCE_TYPE_FILTER_NAMES = [
  "power_generation",
  "power_distribution",
  "power_transmission",
  "power_trading",
  "power_storage",
  "gas_production",
  "gas_distribution",
  "gas_transmission",
  "gas_trading",
  "gas_storage",
  "heat_generation",
  "heat_distribution",
] as const;

export type EruLicenceTypeFilter =
  (typeof ERU_LICENCE_TYPE_FILTER_NAMES)[number];

export const ERU_LICENCE_TYPE_FILTERS: Readonly<
  Record<EruLicenceTypeFilter, EruLicenceTypeCode>
> = {
  power_generation: "11",
  power_distribution: "12",
  power_transmission: "13",
  power_trading: "14",
  power_storage: "17",
  gas_production: "21",
  gas_distribution: "22",
  gas_transmission: "23",
  gas_trading: "24",
  gas_storage: "25",
  heat_generation: "31",
  heat_distribution: "32",
};

/** Application and licence states (`Stav žádosti`) the register lists. */
export const ERU_LICENCE_STATUSES = [
  "Udělená licence",
  "Ve správním řízení",
  "Zamítnutá žádost",
  "Zaniklá licence",
  "Zastavené správní řízení",
  "Zrušená licence",
] as const;

export type EruLicenceStatus = (typeof ERU_LICENCE_STATUSES)[number];

/** Filter spellings of the register states for agent and API inputs. */
export const ERU_LICENCE_STATUS_FILTER_NAMES = [
  "granted",
  "pending",
  "refused",
  "lapsed",
  "discontinued",
  "revoked",
] as const;

export type EruLicenceStatusFilter =
  (typeof ERU_LICENCE_STATUS_FILTER_NAMES)[number];

export const ERU_LICENCE_STATUS_FILTERS: Readonly<
  Record<EruLicenceStatusFilter, EruLicenceStatus>
> = {
  granted: "Udělená licence",
  pending: "Ve správním řízení",
  refused: "Zamítnutá žádost",
  lapsed: "Zaniklá licence",
  discontinued: "Zastavené správní řízení",
  revoked: "Zrušená licence",
};

/**
 * Facility and licence filters. Text filters match the start of the register
 * value, as the register's own search does. Capacity bounds are in MW and
 * apply to the installed electric or thermal output.
 */
export type EruFacilityFilter = {
  /** Municipality of a licensed facility. */
  city?: string | undefined;
  /** Street of a licensed facility. */
  street?: string | undefined;
  /** Cadastral area of a facility: its six-digit code or its name. */
  cadastre?: string | undefined;
  licenceType?: EruLicenceTypeFilter | undefined;
  status?: EruLicenceStatusFilter | undefined;
  minElectricMw?: number | undefined;
  maxElectricMw?: number | undefined;
  minThermalMw?: number | undefined;
  maxThermalMw?: number | undefined;
};

/** What one register call asks for: the holder or licence, then the filter. */
export type EruLicenceQuery =
  | { type: "licence-number"; licenceNumber: string }
  | { type: "holder-ico"; ico: string }
  | { type: "holder-name"; name: string };

export type EruLicenceSearch = {
  query?: EruLicenceQuery | undefined;
  facility?: EruFacilityFilter | undefined;
};

export type EruAddress = {
  street: string | null;
  postalCode: string | null;
  city: string | null;
  district: string | null;
  region: string | null;
  country: string | null;
  textAddress: string;
};

/**
 * The register publishes the holder of a licence held by a legal person, and
 * withholds the holder of a licence held by a natural person.
 */
export type EruHolder =
  | {
      status: "published";
      name: string;
      ico: string | null;
      address: EruAddress | null;
    }
  | { status: "withheld" };

/** A holder the register publishes; a licence is returned only with one. */
export type EruPublishedHolder = Extract<EruHolder, { status: "published" }>;

export type EruCapacityValue = {
  /** Column heading as the register prints it ("Elektrický", "Tepelný"). */
  column: string;
  value: number | null;
};

export type EruCapacityRow = {
  /** Source or output kind as the register prints it ("Celkový", "Vodní"). */
  label: string;
  values: EruCapacityValue[];
};

/** A row the register prints across all columns ("Počet zdrojů", "Vodní tok"). */
export type EruCapacityAttribute = {
  label: string;
  value: string;
};

export type EruCapacityTable = {
  /** Table heading as the register prints it. */
  heading: string | null;
  /** Unit named in the heading, e.g. "MW". */
  unit: string | null;
  rows: EruCapacityRow[];
  attributes: EruCapacityAttribute[];
};

export type EruCadastreEntry = {
  /** Katastrální území. */
  area: string | null;
  /** Kód katastru. */
  code: string | null;
  /** Obec. */
  municipality: string | null;
  /** Vymezení: the parcels the register lists. */
  parcels: string | null;
};

export type EruFacility = {
  /** Evidenční číslo within the licence. */
  number: string;
  name: string | null;
  address: EruAddress | null;
  cadastre: EruCadastreEntry[];
  capacities: EruCapacityTable | null;
};

export type EruLicence = {
  licenceNumber: string;
  type: EruLicenceType;
  /** From the register's list row; the detail page carries no status. */
  status: EruLicenceStatus;
  /** Datum zahájení výkonu licencované činnosti. */
  startedOn: string | null;
  /** Den vzniku oprávnění. */
  authorisedOn: string | null;
  /** Verze licence. */
  version: number | null;
  holder: EruPublishedHolder;
  totals: EruCapacityTable | null;
  /** The licensed facilities the register lists for this call's filter. */
  facilities: EruFacility[];
  /** When the register last refreshed its data, as an ISO date-time. */
  dataUpdatedAt: string | null;
  /** The register's detail page this licence was read from. */
  source_url: string;
};

/** One row of the register's filtered list. */
export type EruListRow = {
  licenceNumber: string;
  /** `null` when the register withholds a natural-person holder. */
  holderName: string | null;
  city: string | null;
  district: string | null;
  region: string | null;
  status: EruLicenceStatus;
  /** Detail page link, narrowed to the facilities matching the filter. */
  detailUrl: string;
  /**
   * The facility numbers the link narrows the detail page to; empty when the
   * link shows every facility of the licence.
   */
  facilityNumbers: readonly string[];
};

export type EruListPage = {
  /** Licences the register matched (`celkem N záznamů`). */
  total: number;
  rows: EruListRow[];
};

/**
 * What one search returns. No search returns a licence whose natural-person
 * holder the register withholds, nor any of its particulars; `withheldMatches`
 * counts those licences.
 */
export type EruLicenceSearchResult = {
  licences: EruLicence[];
  withheldMatches: number;
};

/** The licence detail page, before the list row's status is joined in. */
export type EruLicenceDetail = Omit<
  EruLicence,
  "status" | "source_url" | "holder"
> & { holder: EruHolder };
