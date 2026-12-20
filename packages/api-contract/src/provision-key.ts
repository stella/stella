import type { Brand } from "valibot";

import type { ProvisionReference } from "@stll/legal-ast/provision-reference";

import type { CaseLawJurisdiction } from "./case-law-jurisdictions";

/** Maximum JSON-encoded bytes per passage term, including quotes and escapes. */
export const PROVISION_TERM_MAX_BYTES = 255;

type Section<T extends CaseLawJurisdiction> = Readonly<{
  type: "section";
  jurisdiction: T;
  workIdentifier: string;
  anchor: string;
}>;

type WholeWork<T extends CaseLawJurisdiction> = Readonly<{
  type: "whole-work";
  jurisdiction: Extract<T, "USA">;
  workIdentifier: string;
}>;

/** Stable across consolidation versions and later discovery of a work's ELI. Mint and parse only in legal-atlas. */
export type ProvisionKey<T extends CaseLawJurisdiction = CaseLawJurisdiction> =
  (Section<T> | WholeWork<T>) & Brand<"ProvisionKey">;

export type ProvisionRef<T extends CaseLawJurisdiction = CaseLawJurisdiction> =
  (
    | (Section<T> &
        Readonly<{
          workEli: string | null;
          reference: Readonly<ProvisionReference>;
        }>)
    | (WholeWork<T> & Readonly<{ workEli: string }>)
  ) &
    Brand<"ProvisionKey"> &
    Brand<"ProvisionRef">;

/** Tuple arity carries the kind without changing any existing section frame. */
export const formatProvisionKey = (key: ProvisionKey): string => {
  const { jurisdiction, workIdentifier } = key;
  return JSON.stringify(
    key.type === "section"
      ? [jurisdiction, workIdentifier, key.anchor]
      : [jurisdiction, workIdentifier],
  );
};
