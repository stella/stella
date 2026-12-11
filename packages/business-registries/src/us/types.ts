import type { EntityStatus } from "../shared/status.js";

// Raw Socrata row from the New York Active Corporations snapshot
// (https://data.ny.gov/resource/n9v6-gdp6.json). Socrata omits null
// fields, so every column except dos_id is optional here.
export type NyDosRawRow = {
  dos_id: string;
  current_entity_name?: string;
  initial_dos_filing_date?: string;
  county?: string;
  jurisdiction?: string;
  entity_type?: string;
  dos_process_name?: string;
  dos_process_address_1?: string;
  dos_process_address_2?: string;
  dos_process_city?: string;
  dos_process_state?: string;
  dos_process_zip?: string;
  chairman_name?: string;
  chairman_address_1?: string;
  chairman_address_2?: string;
  chairman_city?: string;
  chairman_state?: string;
  chairman_zip?: string;
  registered_agent_name?: string;
  registered_agent_address_1?: string;
  registered_agent_address_2?: string;
  registered_agent_city?: string;
  registered_agent_state?: string;
  registered_agent_zip?: string;
  location_name?: string;
  location_address_1?: string;
  location_address_2?: string;
  location_city?: string;
  location_state?: string;
  location_zip?: string;
};

// The subset of the Socrata views metadata
// (https://data.ny.gov/api/views/n9v6-gdp6) the adapter consumes.
// rowsUpdatedAt is epoch seconds for the last snapshot load.
export type NyDosSnapshotMetadata = {
  rowsUpdatedAt: number;
};

export type NyDosPartyAddress = {
  name: string | null;
  addressLine1: string | null;
  addressLine2: string | null;
  city: string | null;
  state: string | null;
  postalCode: string | null;
};

export type NyDosCorporation = {
  dosId: string;
  name: string | null;
  initialDosFilingDate: string | null;
  county: string | null;
  jurisdiction: string | null;
  entityType: string | null;
  dosProcess: NyDosPartyAddress | null;
  // The chairman_* columns carry the CEO name and address; the dataset
  // metadata renames chairman_name to "CEO Name".
  ceo: NyDosPartyAddress | null;
  registeredAgent: NyDosPartyAddress | null;
  location: NyDosPartyAddress | null;
  // Presence in this dataset means active: the snapshot holds active
  // corporations only, so a found record is active and an absent DOS
  // ID is reported by the caller as unknown status.
  status: EntityStatus;
  snapshotDate: string;
  registryUrl: string;
};
