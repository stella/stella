import * as v from "valibot";

import {
  ERU_LICENCE_STATUS_FILTER_NAMES,
  ERU_LICENCE_TYPE_FILTER_NAMES,
  type EruFacilityFilter,
} from "@stll/business-registries/eru";

const facilityText = v.pipe(v.string(), v.minLength(1), v.maxLength(100));
const megawatts = v.pipe(v.number(), v.minValue(0));

/**
 * Facility and licence filters for registers that publish licensed facilities
 * (today the Czech energy licence register). Text filters match the start of
 * the register value. An empty filter is refused by the register adapter.
 */
export const registryFacilityFilterSchema = v.strictObject({
  city: v.optional(
    v.pipe(facilityText, v.description("Facility municipality")),
  ),
  street: v.optional(v.pipe(facilityText, v.description("Facility street"))),
  cadastre: v.optional(
    v.pipe(facilityText, v.description("Cadastral area code or name")),
  ),
  licence_type: v.optional(
    v.pipe(
      v.picklist(ERU_LICENCE_TYPE_FILTER_NAMES),
      v.description("Licence type"),
    ),
  ),
  status: v.optional(
    v.pipe(
      v.picklist(ERU_LICENCE_STATUS_FILTER_NAMES),
      v.description("Licence status"),
    ),
  ),
  min_electric_mw: v.optional(
    v.pipe(megawatts, v.description("Min electric MW")),
  ),
  max_electric_mw: v.optional(
    v.pipe(megawatts, v.description("Max electric MW")),
  ),
  min_thermal_mw: v.optional(
    v.pipe(megawatts, v.description("Min thermal MW")),
  ),
  max_thermal_mw: v.optional(
    v.pipe(megawatts, v.description("Max thermal MW")),
  ),
});

export type RegistryFacilityFilter = v.InferOutput<
  typeof registryFacilityFilterSchema
>;

/** The filter when it sets anything; an empty filter is no facility search. */
export const presentFacilityFilter = (
  filter: RegistryFacilityFilter,
): RegistryFacilityFilter | null =>
  Object.values(filter).some((value) => value !== undefined) ? filter : null;

export const toEruFacilityFilter = (
  filter: RegistryFacilityFilter,
): EruFacilityFilter => ({
  city: filter.city,
  street: filter.street,
  cadastre: filter.cadastre,
  licenceType: filter.licence_type,
  status: filter.status,
  minElectricMw: filter.min_electric_mw,
  maxElectricMw: filter.max_electric_mw,
  minThermalMw: filter.min_thermal_mw,
  maxThermalMw: filter.max_thermal_mw,
});
