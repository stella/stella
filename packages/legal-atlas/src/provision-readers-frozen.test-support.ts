/**
 * What the public provision readers make of a fixed set of Czech and Slovak
 * citations: the read-time resolver, its anchor round trip, the subdivision
 * reader and the decision grammar's locators. The set and its outputs are
 * recorded in `__fixtures__/provision-readers-frozen.json`; a change to how a
 * profile is read must leave every output byte-identical unless the change
 * means to alter it.
 */
import { panic } from "better-result";

import { CZ_PROFILE } from "./cz-provision-citation-profile";
import { PROVISION_CITATION_GRAMMARS } from "./provision-citation-grammars";
import type { JurisdictionProfile } from "./provision-citation-profile";
import {
  anchorProvisionCitation,
  readSectionSubdivisions,
  resolveProvisionCitation,
} from "./provision-citation-resolve";
import { SK_PROFILE } from "./sk-provision-citation-profile";

export const FROZEN_CITED_ON = "2026-10-14";

export type FrozenJurisdiction = "CZE" | "SVK";

export type FrozenInput = {
  jurisdiction: FrozenJurisdiction;
  kind: "citation" | "subdivisions" | "sentence";
  text: string;
};

const PROFILES = {
  CZE: CZ_PROFILE,
  SVK: SK_PROFILE,
} as const satisfies Record<FrozenJurisdiction, JurisdictionProfile>;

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
      return { subdivisions: readSectionSubdivisions(text, profile) };
    }
    case "sentence": {
      const grammar = PROVISION_CITATION_GRAMMARS[jurisdiction];
      return grammar.status === "supported"
        ? {
            provisions: grammar.locateAbbreviatedProvisions(text),
            gazettes: grammar.locateGazetteCitations(text),
          }
        : { provisions: [], gazettes: [] };
    }
    default: {
      kind satisfies never;
      return panic(`Unhandled frozen input kind: ${String(kind)}`);
    }
  }
};
