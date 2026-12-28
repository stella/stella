import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import {
  ADAPTER_MANIFESTS,
  IMPORT_SOURCE_MANIFESTS,
  STATED_ECLI_IDENTITY,
} from "@stll/case-law-ingestion-core/adapter-manifest";

import { listSourceRegistrations } from "@/api/handlers/case-law/ingestion/adapters/adapter-registry";
import { metadataUrlSchemaForAdapter } from "@/api/handlers/case-law/ingestion/metadata-url-schemas";
import { sourceContractForAdapter } from "@/api/handlers/case-law/ingestion/pipeline/source-contract";

const declaredEcliIdentity = (
  registration: ReturnType<typeof listSourceRegistrations>[number],
) => {
  switch (registration.capability) {
    case "crawl":
      return ADAPTER_MANIFESTS[registration.key].statedEcliIdentity;
    case "import":
      return IMPORT_SOURCE_MANIFESTS[registration.key].statedEcliIdentity;
    default:
      registration satisfies never;
      return panic("Unhandled source registration");
  }
};

describe("source contract", () => {
  // The pipeline decides re-keying from the contract, not the manifest: every
  // registered source must reach it with the identity its manifest declares.
  for (const registration of listSourceRegistrations()) {
    test(`${registration.key} carries its declared ECLI identity and metadata schema`, () => {
      const contract = sourceContractForAdapter(registration.key);
      expect(Object.hasOwn(contract, "datePolicy")).toBe(
        registration.key === "hu-bhgy",
      );
      expect(contract.statedEcliIdentity).toBe(
        declaredEcliIdentity(registration),
      );
      expect(contract.metadataUrlSchema).toBe(
        metadataUrlSchemaForAdapter(registration.key),
      );
    });
  }

  test("a source that publishes no decisions declares no decision identity", () => {
    const companions = listSourceRegistrations()
      .map(({ key }) => sourceContractForAdapter(key))
      .filter(
        ({ heldDecisionAttachment }) =>
          heldDecisionAttachment?.recordKind === "companion",
      );
    expect(companions.length).toBeGreaterThan(0);
    for (const { adapterKey, statedEcliIdentity } of companions) {
      expect({ adapterKey, statedEcliIdentity }).toEqual({
        adapterKey,
        statedEcliIdentity: STATED_ECLI_IDENTITY.NONE,
      });
    }
  });

  test("a key no manifest declares never adopts by ECLI", () => {
    expect(
      sourceContractForAdapter(`unregistered-${Bun.randomUUIDv7()}`)
        .statedEcliIdentity,
    ).toBe(STATED_ECLI_IDENTITY.NONE);
  });
});
