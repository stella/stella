import {
  type BusinessRegistrySlug,
  isBusinessRegistrySlug,
} from "@stll/api-contract";
import { TEMPLATE_INPUT_TYPES } from "@stll/api-contract/template-recipe";

export type LookupRegistry = BusinessRegistrySlug;

/** Narrows a manifest's raw lookup registry to a supported slug, so the Studio
 *  restores lookups for every offered registry — not just KRS — on reopen. */
export const isLookupRegistry = (value: unknown): value is LookupRegistry =>
  isBusinessRegistrySlug(value);

export const INPUT_TYPES = TEMPLATE_INPUT_TYPES;

export type InputType = (typeof INPUT_TYPES)[number];

const INPUT_TYPE_SET: ReadonlySet<string> = new Set(INPUT_TYPES);

export const isInputType = (value: string): value is InputType =>
  INPUT_TYPE_SET.has(value);
