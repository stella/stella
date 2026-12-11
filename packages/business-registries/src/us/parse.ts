import { trimToNull } from "../shared/strings.js";
import type {
  NyDosCorporation,
  NyDosPartyAddress,
  NyDosRawRow,
  NyDosSnapshotMetadata,
} from "./types.js";

const parsePartyAddress = (
  name: unknown,
  addressLine1: unknown,
  addressLine2: unknown,
  city: unknown,
  state: unknown,
  postalCode: unknown,
): NyDosPartyAddress | null => {
  const party = {
    name: trimToNull(name),
    addressLine1: trimToNull(addressLine1),
    addressLine2: trimToNull(addressLine2),
    city: trimToNull(city),
    state: trimToNull(state),
    postalCode: trimToNull(postalCode),
  };
  return Object.values(party).every((value) => value === null) ? null : party;
};

export const parseNyDosRow = (
  raw: NyDosRawRow,
  snapshotDate: string,
  registryUrl: string,
): NyDosCorporation => ({
  dosId: raw.dos_id,
  name: trimToNull(raw.current_entity_name),
  initialDosFilingDate: trimToNull(raw.initial_dos_filing_date),
  county: trimToNull(raw.county),
  jurisdiction: trimToNull(raw.jurisdiction),
  entityType: trimToNull(raw.entity_type),
  dosProcess: parsePartyAddress(
    raw.dos_process_name,
    raw.dos_process_address_1,
    raw.dos_process_address_2,
    raw.dos_process_city,
    raw.dos_process_state,
    raw.dos_process_zip,
  ),
  ceo: parsePartyAddress(
    raw.chairman_name,
    raw.chairman_address_1,
    raw.chairman_address_2,
    raw.chairman_city,
    raw.chairman_state,
    raw.chairman_zip,
  ),
  registeredAgent: parsePartyAddress(
    raw.registered_agent_name,
    raw.registered_agent_address_1,
    raw.registered_agent_address_2,
    raw.registered_agent_city,
    raw.registered_agent_state,
    raw.registered_agent_zip,
  ),
  location: parsePartyAddress(
    raw.location_name,
    raw.location_address_1,
    raw.location_address_2,
    raw.location_city,
    raw.location_state,
    raw.location_zip,
  ),
  status: { type: "active" },
  snapshotDate,
  registryUrl,
});

export const parseSnapshotDate = (metadata: NyDosSnapshotMetadata): string =>
  new Date(metadata.rowsUpdatedAt * 1000).toISOString();
