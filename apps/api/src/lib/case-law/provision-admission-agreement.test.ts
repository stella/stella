import { describe, expect, test } from "bun:test";

import { CASE_LAW_JURISDICTIONS } from "@stll/api-contract/case-law-jurisdictions";
import { PROVISION_LINK_CAPABILITIES } from "@stll/api-contract/provision-link-capability";
import { PROVISION_CITATION_GRAMMARS } from "@stll/legal-atlas/provision-citation-grammars";
import { ADMITTED_PROVISION_JURISDICTIONS } from "@stll/legal-atlas/provision-citation-profile";
import { PROVISION_EXTRACTION_ADMISSION_SCOPES } from "@stll/legal-atlas/provision-extraction-admission";

import {
  LAW_PROFILES,
  LAW_RESOLVERS,
  resolveCzechLaw,
  resolveHungarianLaw,
  resolveSlovakLaw,
} from "@/api/handlers/legal-resolve/law";

/**
 * Every table that decides per jurisdiction whether provision citations are
 * read, held to the admission map (`PROVISION_CITATION_ADMISSION`). Most are
 * not derived from it yet: this test fails the moment one admits or drops a
 * national jurisdiction the map does not. A table that becomes derived from
 * the map leaves this list in the change that derives it.
 *
 * Non-national readers are named, never silently skipped: EU instruments
 * have their own grammar, and US Code citations theirs.
 */
const ADMITTED = [...ADMITTED_PROVISION_JURISDICTIONS].toSorted();

/** Jurisdictions a table may support for reasons other than a national profile. */
const NOT_NATIONAL = {
  EU: "EU instruments: their own grammar (eu-provision-citations)",
  USA: "US Code citations: their own read-time grammar",
} as const;

const national = (keys: readonly string[]): string[] =>
  keys.filter((key) => !Object.hasOwn(NOT_NATIONAL, key)).toSorted();

describe("every per-jurisdiction provision table agrees with the admission map", () => {
  test("provision link capability (api-contract provision-link-capability.ts: list-for-decision, provision-pending, provision-capability-coverage)", () => {
    const supported = Object.entries(PROVISION_LINK_CAPABILITIES)
      .filter(([, capability]) => capability.type === "supported")
      .map(([jurisdiction]) => jurisdiction);
    expect(national(supported)).toEqual(ADMITTED);
  });

  test("read-time citation grammars (legal-atlas provision-citation-grammars.ts: provision-key, provision-anchor-lineage, web statute labels and decision anchors)", () => {
    const supported = Object.values(PROVISION_CITATION_GRAMMARS)
      .filter((grammar) => grammar.status === "supported")
      .map((grammar) => grammar.jurisdiction);
    expect(national(supported)).toEqual(ADMITTED);
    expect(
      supported.filter((key) => Object.hasOwn(NOT_NATIONAL, key)).toSorted(),
    ).toEqual(Object.keys(NOT_NATIONAL).toSorted());
  });

  test("law resolver profiles (api law.ts LAW_PROFILES), keyed by the admitted type", () => {
    expect(Object.keys(LAW_PROFILES).toSorted()).toEqual(ADMITTED);
  });

  test("law resolvers (api law.ts LAW_RESOLVERS): admitted, plus the Hungarian gazette reader for legislation only", () => {
    const served = Object.entries(LAW_RESOLVERS)
      .filter(([, resolver]) =>
        [resolveCzechLaw, resolveSlovakLaw, resolveHungarianLaw].some(
          (reader) => reader === resolver,
        ),
      )
      .map(([jurisdiction]) => jurisdiction);
    // HUN reads Magyar Közlöny designations for statute lookups; it reads no
    // provision citation in a decision, so it is not an admission.
    expect(served.filter((key) => key !== "HUN").toSorted()).toEqual(ADMITTED);
  });

  test("EU extraction scopes (legal-atlas provision-extraction-admission.ts: provision-state-backfill) cover every jurisdiction, not a national set", () => {
    const scoped = [
      ...new Set(
        PROVISION_EXTRACTION_ADMISSION_SCOPES.map(
          ({ jurisdiction }) => jurisdiction,
        ),
      ),
    ].toSorted();
    expect(scoped).toEqual([...CASE_LAW_JURISDICTIONS].toSorted());
  });
});

/**
 * Places that name jurisdictions but hold no national supported set to
 * compare: each is listed with why, so a reviewer sees the whole inventory.
 */
const NAMED_NOT_COMPARED = [
  "api provision-filter.ts caseLawProvisionFilterSchema: the only jurisdiction literal is EU (national filters carry none)",
  "api mcp/case-law-search-input.ts provision description: free text naming EU acts",
  "api mcp/stella-tools-case-law-helpers.ts EU branch: EU instruments, before the admitted profile lookup",
  "api handlers/case-law/public-response-schemas.ts coverage country enum: every case-law jurisdiction, not an admission",
] as const;

test("the inventory of places not compared is stated", () => {
  expect(NAMED_NOT_COMPARED).toHaveLength(4);
});

/**
 * The ungated readers exist for tools, tests and offline measurement. No
 * request-path code in the API may reach them: it takes admitted profiles.
 */
const UNGATED = [
  "resolveProvisionCitationWithProfile",
  "extractionProfileFor",
  "PROFILED_PROVISION_PROFILES",
  "PROFILED_PROVISION_JURISDICTIONS",
] as const;

test("no API source outside tests reaches an ungated profile reader", async () => {
  const root = `${import.meta.dir}/../../`;
  const offenders: string[] = [];
  for await (const path of new Bun.Glob("**/*.{ts,tsx}").scan(root)) {
    if (/\.(test|spec)\.tsx?$|test-support|fixtures?\//u.test(path)) {
      continue;
    }
    const source = await Bun.file(`${root}${path}`).text();
    for (const name of UNGATED) {
      if (new RegExp(`\\b${name}\\b`, "u").test(source)) {
        offenders.push(`${path}: ${name}`);
      }
    }
  }
  expect(offenders).toEqual([]);
});
