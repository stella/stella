import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { CASE_LAW_JURISDICTIONS } from "@stll/api-contract/case-law-jurisdictions";
import { PROVISION_LINK_CAPABILITIES } from "@stll/api-contract/provision-link-capability";
import { PROVISION_CITATION_GRAMMARS } from "@stll/legal-atlas/provision-citation-grammars";
import { PROVISION_CITATION_ADMISSION } from "@stll/legal-atlas/provision-citation-profile";
import { PROVISION_EXTRACTION_ADMISSION_SCOPES } from "@stll/legal-atlas/provision-extraction-admission";

import {
  LAW_PROFILES,
  LAW_RESOLVERS,
  unavailableLawResolver,
} from "@/api/handlers/legal-resolve/law";

/**
 * Every table that decides per jurisdiction whether provision citations are
 * read, checked key by key against the admission map
 * (`PROVISION_CITATION_ADMISSION`): an admitted jurisdiction must be served,
 * every other one must not be, unless the table names it as an exemption
 * with its own expected state and a reason. Most tables are not derived from
 * the map yet; this test fails the moment one admits, drops or adds a
 * jurisdiction the map does not agree with. A table that becomes derived
 * from the map leaves this file in the change that derives it.
 */
const isAdmitted = (jurisdiction: string): boolean =>
  Object.entries(PROVISION_CITATION_ADMISSION).some(
    ([key, admission]) =>
      key === jurisdiction && admission.state === "admitted",
  );

type Exemption<State> = { expected: State; reason: string };

/** Each key of a table: served exactly when admitted, or as its exemption states. */
const agreesKeyByKey = <State>(
  table: Readonly<Record<string, State>>,
  served: (state: State) => boolean,
  exemptions: Readonly<Record<string, Exemption<boolean>>>,
): string[] =>
  Object.entries(table).flatMap(([jurisdiction, state]) => {
    const exemption = exemptions[jurisdiction];
    const expected = exemption?.expected ?? isAdmitted(jurisdiction);
    return served(state) === expected
      ? []
      : [
          `${jurisdiction}: served=${String(served(state))}, expected ${String(expected)}`,
        ];
  });

describe("every per-jurisdiction provision table agrees with the admission map, key by key", () => {
  test("provision link capability (api-contract provision-link-capability.ts: list-for-decision, provision-pending, provision-capability-coverage)", () => {
    expect(Object.keys(PROVISION_LINK_CAPABILITIES).toSorted()).toEqual(
      [...CASE_LAW_JURISDICTIONS].toSorted(),
    );
    expect(
      agreesKeyByKey(
        PROVISION_LINK_CAPABILITIES,
        (capability) => capability.type === "supported",
        {
          EU: {
            expected: false,
            reason: "EU links wait for a multilingual profile",
          },
        },
      ),
    ).toEqual([]);
    expect(PROVISION_LINK_CAPABILITIES.EU).toEqual({
      type: "notSupportedYet",
      reason: "no_multilingual_profile",
    });
  });

  test("read-time citation grammars (legal-atlas provision-citation-grammars.ts: provision-key, provision-anchor-lineage, web statute labels and decision anchors)", () => {
    expect(Object.keys(PROVISION_CITATION_GRAMMARS).toSorted()).toEqual(
      [...CASE_LAW_JURISDICTIONS].toSorted(),
    );
    expect(
      agreesKeyByKey(
        PROVISION_CITATION_GRAMMARS,
        (grammar) => grammar.status === "supported",
        {
          EU: {
            expected: true,
            reason:
              "EU instruments: their own grammar (eu-provision-citations)",
          },
          USA: {
            expected: true,
            reason: "US Code citations: their own read-time grammar",
          },
        },
      ),
    ).toEqual([]);
  });

  test("law resolver profiles (api law.ts LAW_PROFILES), keyed by the admitted type", () => {
    expect(
      Object.keys(LAW_PROFILES).filter(
        (jurisdiction) => !isAdmitted(jurisdiction),
      ),
    ).toEqual([]);
    expect(
      CASE_LAW_JURISDICTIONS.filter(
        (jurisdiction) =>
          isAdmitted(jurisdiction) &&
          !Object.hasOwn(LAW_PROFILES, jurisdiction),
      ),
    ).toEqual([]);
  });

  test("law resolvers (api law.ts LAW_RESOLVERS)", () => {
    expect(Object.keys(LAW_RESOLVERS).toSorted()).toEqual(
      [...CASE_LAW_JURISDICTIONS].toSorted(),
    );
    expect(
      agreesKeyByKey(
        LAW_RESOLVERS,
        (resolver) => resolver !== unavailableLawResolver,
        {
          HUN: {
            expected: true,
            reason:
              "reads Magyar Közlöny designations for statute lookups; reads no provision citation in a decision",
          },
        },
      ),
    ).toEqual([]);
  });

  test("EU extraction scopes (legal-atlas provision-extraction-admission.ts: provision-state-backfill) cover every jurisdiction, as the EU grammar is not national", () => {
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
 * Places that name jurisdictions but hold no per-jurisdiction serving state
 * to compare, each with why, so a reviewer sees the whole inventory.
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
 * The reader over any profile lives in its own entry,
 * `@stll/legal-atlas/provision-citation-resolve-tools`, over the package's
 * private `provision-citation-resolve-core`. No shipped source in any
 * workspace may import either, by any specifier: a re-export or an alias
 * would have to name one of them, so the scan reads import specifiers, not
 * identifiers. Only the two entry files themselves read the core.
 */
const UNGATED_SPECIFIER =
  /(?:^|\/)provision-citation-resolve-(?:tools|core)(?:\.ts)?$/u;
const ENTRY_FILES = new Set([
  "packages/legal-atlas/src/provision-citation-resolve.ts",
  "packages/legal-atlas/src/provision-citation-resolve-tools.ts",
]);
const SPECIFIER =
  /(?:from\s*|import\s*\(\s*|require\s*\(\s*|import\s+)["'](?<specifier>[^"']+)["']/gu;
const NOT_SHIPPED =
  /\.(?:test|spec)\.[cm]?[jt]sx?$|test-support|__fixtures__|\/fixtures?\//u;

test("no shipped source in any workspace imports the ungated provision reader", () => {
  const root = `${import.meta.dir}/../../../../..`;
  const listed = Bun.spawnSync(["git", "ls-files", "--", "apps", "packages"], {
    cwd: root,
  });
  expect(listed.exitCode).toBe(0);
  const offenders = listed.stdout
    .toString()
    .split("\n")
    .filter((path) => /\.[cm]?[jt]sx?$/u.test(path))
    .filter((path) => !NOT_SHIPPED.test(path) && !ENTRY_FILES.has(path))
    .flatMap((path) => {
      const source = readFileSync(`${root}/${path}`, "utf-8");
      return [...source.matchAll(SPECIFIER)]
        .map((match) => match.groups?.["specifier"] ?? "")
        .filter((specifier) => UNGATED_SPECIFIER.test(specifier))
        .map((specifier) => `${path}: ${specifier}`);
    });
  expect(offenders).toEqual([]);
});
