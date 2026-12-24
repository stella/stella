import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import { CASE_LAW_JURISDICTIONS } from "@stll/api-contract/case-law-jurisdictions";
import { provisionNumberingOf } from "@stll/legal-ast/statute-anchor-scheme";

import {
  ADMITTED_PROVISION_JURISDICTIONS,
  type AdmittedIn,
  type AdmittedProvisionJurisdiction,
  PROFILED_PROVISION_JURISDICTIONS,
  type ProfiledIn,
  PROVISION_CITATION_ADMISSION,
  type ReadableProfile,
} from "./provision-citation-profile";
import {
  ADMITTED_PROVISION_PROFILES,
  type AdmittedProfile,
  extractionProfileFor,
  isAdmittedProfile,
  PROFILED_PROVISION_PROFILES,
  provisionCitationProfileFor,
} from "./provision-citation-profiles";
import * as facade from "./provision-citation-resolve";
import { resolveProvisionCitation } from "./provision-citation-resolve";

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/u;

describe("raised provision numbers", () => {
  test("only Poland reads them, as its anchor scheme states", () => {
    const raised = Object.values(PROFILED_PROVISION_PROFILES).filter(
      ({ sectionNumberShapes = [] }) =>
        sectionNumberShapes.includes("superscript"),
    );
    expect(raised.map(({ jurisdiction }) => jurisdiction)).toEqual(["POL"]);
    for (const profile of Object.values(PROFILED_PROVISION_PROFILES)) {
      expect(provisionNumberingOf(profile.anchor)).toBe(
        raised.includes(profile) ? "raised" : "plain",
      );
    }
  });
});

describe("provision citation admission", () => {
  test("states every case-law jurisdiction, and only those", () => {
    expect(Object.keys(PROVISION_CITATION_ADMISSION).toSorted()).toEqual(
      [...CASE_LAW_JURISDICTIONS].toSorted(),
    );
  });

  test("records each jurisdiction's own decision: its own entry, day and reason", () => {
    const entries = Object.entries(PROVISION_CITATION_ADMISSION);
    // No entry is shared between jurisdictions.
    expect(new Set(entries.map(([, admission]) => admission)).size).toBe(
      entries.length,
    );
    for (const [jurisdiction, admission] of entries) {
      expect(admission.statedOn).toMatch(ISO_DAY);
      if (admission.state !== "admitted") {
        // A reason names the jurisdiction it was written for.
        expect(admission.reason.startsWith(`${jurisdiction}: `)).toBe(true);
        expect(admission.reason.length).toBeGreaterThan(
          jurisdiction.length + 10,
        );
      }
    }
  });

  test("derives the profiled and admitted lists, and both registries, from the map", () => {
    expect(PROFILED_PROVISION_JURISDICTIONS.toSorted()).toEqual([
      "CZE",
      "POL",
      "SVK",
    ]);
    expect(ADMITTED_PROVISION_JURISDICTIONS).toEqual(["CZE", "SVK"]);
    expect(Object.keys(PROFILED_PROVISION_PROFILES).toSorted()).toEqual(
      [...PROFILED_PROVISION_JURISDICTIONS].toSorted(),
    );
    expect(Object.keys(ADMITTED_PROVISION_PROFILES).toSorted()).toEqual(
      [...ADMITTED_PROVISION_JURISDICTIONS].toSorted(),
    );
  });

  test("serves Czech and Slovak to the live readers", () => {
    expect(provisionCitationProfileFor("CZE")).toBe(
      ADMITTED_PROVISION_PROFILES.CZE,
    );
    expect(provisionCitationProfileFor("SVK")).toBe(
      ADMITTED_PROVISION_PROFILES.SVK,
    );
  });

  test("serves no profile for a jurisdiction without one", () => {
    for (const jurisdiction of ["HUN", "EU", "USA", "XXX", "cze", ""]) {
      expect(provisionCitationProfileFor(jurisdiction)).toBeNull();
      expect(extractionProfileFor(jurisdiction)).toBeNull();
    }
  });

  test("keeps the Polish profile, which only parses, from the live readers", () => {
    expect(extractionProfileFor("POL")).toBe(PROFILED_PROVISION_PROFILES.POL);
    expect(provisionCitationProfileFor("POL")).toBeNull();
    expect(isAdmittedProfile(PROFILED_PROVISION_PROFILES.POL)).toBe(false);
  });
});

describe("the types keep a profile that only parses away from live readers and writers", () => {
  type Synthetic = {
    readonly AAA: { readonly state: "admitted" };
    readonly PPP: { readonly state: "parses" };
    readonly NNN: { readonly state: "no-profile" };
  };

  test("a parses jurisdiction is profiled, never admitted", () => {
    const profiled: ProfiledIn<Synthetic>[] = ["AAA", "PPP"];
    const admittedOnly: AdmittedIn<Synthetic>[] = ["AAA"];
    // @ts-expect-error a jurisdiction that only parses is not admitted
    const parses: AdmittedIn<Synthetic> = "PPP";
    // @ts-expect-error a jurisdiction without a profile is not profiled
    const none: ProfiledIn<Synthetic> = "NNN";
    expect([profiled, admittedOnly, parses, none]).toHaveLength(4);
  });

  test("a writer or request-path consumer cannot take an extraction profile", () => {
    const writer = (profile: AdmittedProfile): string => profile.jurisdiction;
    const extracted: ReadableProfile =
      extractionProfileFor("CZE") ?? panic("CZE has a profile");
    // @ts-expect-error an extraction profile is not an admitted one
    expect(writer(extracted)).toBe("CZE");
    expect(writer(ADMITTED_PROVISION_PROFILES.CZE)).toBe("CZE");
  });
});

describe("admission is a runtime fact, not only a type", () => {
  test("the resolver refuses a copy of an admitted profile", () => {
    const read = (profile: AdmittedProfile) =>
      resolveProvisionCitation({
        text: "§ 1 OZ",
        profile,
        citedOn: "2026-01-01",
      });
    expect(() => read(ADMITTED_PROVISION_PROFILES.CZE)).not.toThrow();
    // A spread keeps the type, but it is a new object outside the registry.
    const copy: AdmittedProfile = { ...ADMITTED_PROVISION_PROFILES.CZE };
    expect(isAdmittedProfile(copy)).toBe(false);
    expect(() => read(copy)).toThrow(/not an admitted registry profile/u);
  });

  test("every registered profile names the jurisdiction it is filed under", () => {
    for (const [key, profile] of Object.entries(PROFILED_PROVISION_PROFILES)) {
      expect(profile.jurisdiction as string).toBe(key);
    }
  });

  test("a writer keyed by the admitted type takes ADMITTED_PROVISION_PROFILES, not the profiled record", () => {
    const writerProfiles: Readonly<
      Record<AdmittedProvisionJurisdiction, AdmittedProfile>
    > = ADMITTED_PROVISION_PROFILES;
    // @ts-expect-error the profiled record holds profiles that are not admitted
    const wrong: Readonly<
      Record<AdmittedProvisionJurisdiction, AdmittedProfile>
    > = PROFILED_PROVISION_PROFILES;
    expect([writerProfiles, wrong]).toHaveLength(2);
  });

  test("an admitted profile's jurisdiction is an admitted one, in type and in fact", () => {
    const jurisdictions: readonly AdmittedProvisionJurisdiction[] =
      Object.values(ADMITTED_PROVISION_PROFILES).map(
        ({ jurisdiction }) => jurisdiction,
      );
    expect(jurisdictions).toEqual(ADMITTED_PROVISION_JURISDICTIONS);
    // @ts-expect-error a profiled jurisdiction need not be an admitted one
    const wrong: AdmittedProvisionJurisdiction =
      PROFILED_PROVISION_PROFILES.POL.jurisdiction;
    expect(jurisdictions).not.toContain(wrong);
  });
});

describe("every profile-taking reader of the public entry refuses an unregistered profile", () => {
  const copy: AdmittedProfile = { ...ADMITTED_PROVISION_PROFILES.CZE };
  const real = ADMITTED_PROVISION_PROFILES.CZE;
  const plainPath = {
    unit: "section",
    section: 1,
    sectionSuffix: null,
    subsection: null,
    letter: null,
    point: null,
  } as const;
  // Renderers take what the profile's check and reader produced.
  const path = facade
    .checkProvisionPath(real, plainPath)
    .unwrap("the Czech profile spells this path");
  const subdivision =
    facade.readSectionSubdivisions("odst. 1", real) ??
    panic("the Czech profile reads this subdivision");

  // One call per function the public entry exports, with the profile it is
  // given. A new export fails the coverage check below until it is listed
  // here, or named as taking no profile.
  const CALLS = {
    resolveProvisionCitation: (profile: AdmittedProfile) =>
      facade.resolveProvisionCitation({
        text: "§ 1 OZ",
        profile,
        citedOn: "2026-01-01",
      }),
    resolveActCitation: (profile: AdmittedProfile) =>
      facade.resolveActCitation({
        text: "zákon č. 89/2012 Sb.",
        profile,
        citedOn: "2026-01-01",
      }),
    sharedActNameSince: (profile: AdmittedProfile) =>
      facade.sharedActNameSince({
        text: "OZ",
        profile,
        citedOn: "2026-01-01",
      }),
    provisionSectionOffsets: (profile: AdmittedProfile) =>
      facade.provisionSectionOffsets("§ 1 OZ", profile),
    readSectionSubdivisions: (profile: AdmittedProfile) =>
      facade.readSectionSubdivisions("odst. 1", profile),
    renderProvisionAnchor: (profile: AdmittedProfile) =>
      facade.renderProvisionAnchor(profile, path),
    renderSubdivisionCitation: (profile: AdmittedProfile) =>
      facade.renderSubdivisionCitation(profile, subdivision),
    nominativeTitle: (profile: AdmittedProfile) =>
      facade.nominativeTitle("zákona o obcích", profile),
    checkProvisionPath: (profile: AdmittedProfile) =>
      facade.checkProvisionPath(profile, plainPath),
  } as const;
  /** Takes a jurisdiction code and reads the admitted lookup itself. */
  const TAKES_NO_PROFILE = ["anchorProvisionCitation"];

  test("lists every exported function", () => {
    const exported = Object.entries(facade)
      .filter(([, value]) => typeof value === "function")
      .map(([name]) => name)
      .toSorted();
    expect(exported).toEqual(
      [...Object.keys(CALLS), ...TAKES_NO_PROFILE].toSorted(),
    );
  });

  test.each(Object.entries(CALLS))(
    "%s refuses a copy and reads the registered one",
    (_name, call) => {
      expect(() => call(copy)).toThrow(/not an admitted registry profile/u);
      expect(() => call(real)).not.toThrow();
    },
  );
});

describe("the names a book is linked by to another act", () => {
  const bare = (name: string) => name.replaceAll(/\s|\.$/gu, "");
  for (const jurisdiction of ADMITTED_PROVISION_JURISDICTIONS) {
    const profile = ADMITTED_PROVISION_PROFILES[jurisdiction];
    test(`${jurisdiction}: each is an alias one act alone bears`, () => {
      const names = [
        ...profile.aliases,
        ...profile.titles,
        ...profile.sharedNameGrammar.inLegalWriting,
      ].flatMap(({ spellings, identifier: { number, year } }) =>
        spellings.map((spelling) => ({
          name: bare(spelling),
          act: `${String(number)}/${String(year)}`,
        })),
      );
      for (const { spelling } of profile.sharedNameGrammar.ofOneAct) {
        const bearers = names.filter(({ name }) => name === bare(spelling));
        expect({
          spelling,
          acts: new Set(bearers.map(({ act }) => act)).size,
        }).toEqual({ spelling, acts: 1 });
      }
    });
  }
});
