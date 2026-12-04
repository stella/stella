/**
 * What the public provision readers make of a fixed set of Czech and Slovak
 * citations: the read-time resolver, its anchor round trip, the subdivision
 * reader and the decision grammar's locators. The set and its outputs are
 * recorded in `__fixtures__/provision-readers-frozen.json`; a change to how a
 * profile is read must leave every output byte-identical unless the change
 * means to alter it.
 */
import { panic } from "better-result";

import { PROVISION_CITATION_GRAMMARS } from "./provision-citation-grammars";
import {
  ADMITTED_PROVISION_PROFILES,
  type AdmittedProfile,
} from "./provision-citation-profiles";
import {
  anchorProvisionCitation,
  readSectionSubdivisions,
  resolveProvisionCitation,
} from "./provision-citation-resolve";

const FROZEN_CITED_ON = "2026-10-14";

type FrozenJurisdiction = "CZE" | "SVK";

export type FrozenInput = {
  jurisdiction: FrozenJurisdiction;
  kind: "citation" | "subdivisions" | "sentence";
  text: string;
};

const PROFILES = {
  CZE: ADMITTED_PROVISION_PROFILES.CZE,
  SVK: ADMITTED_PROVISION_PROFILES.SVK,
} as const satisfies Record<FrozenJurisdiction, AdmittedProfile>;

/** Every output a reader gives for one input, as plain JSON. */
export const frozenOutputs = ({ jurisdiction, kind, text }: FrozenInput) => {
  const profile = PROFILES[jurisdiction];
  switch (kind) {
    case "citation": {
      const resolution = resolveProvisionCitation({
        text,
        profile,
        citedOn: FROZEN_CITED_ON,
      });
      return {
        resolution,
        readBack:
          resolution.status === "resolved"
            ? anchorProvisionCitation({
                anchor: resolution.anchor,
                jurisdiction,
                workIdentifier: resolution.workIdentifier,
              })
            : null,
      };
    }
    case "subdivisions": {
      // The checked path's plain value: the same data the fixture records.
      return {
        subdivisions: readSectionSubdivisions(text, profile)?.value ?? null,
      };
    }
    case "sentence": {
      const grammar = PROVISION_CITATION_GRAMMARS[jurisdiction];
      return {
        provisions: grammar.locateAbbreviatedProvisions(text),
        gazettes: grammar.locateGazetteCitations(text),
      };
    }
    default: {
      kind satisfies never;
      return panic(`Unhandled frozen input kind: ${String(kind)}`);
    }
  }
};
