import { expect, test } from "bun:test";

import {
  ADAPTER_MANIFESTS,
  IMPORT_SOURCE_MANIFESTS,
} from "@stll/case-law-ingestion-core/adapter-manifest";

import { listSourceRegistrations } from "./adapter-registry";
import type { SourceRegistrationKey } from "./adapter-registry";
import { buildCzNsSbirkaDecision } from "./cz-ns-sbirka";
import { assembleCzRegionalDecision } from "./cz-regional";

const manifests = { ...ADAPTER_MANIFESTS, ...IMPORT_SOURCE_MANIFESTS };

type DocumentEvidence = {
  name: string;
  court: string;
  read: (name?: string) => string | undefined;
};

const documentEvidence = {
  "cz-ns-sbirka": {
    name: "Nejvyššího soudu",
    court: "Nejvyšší soud",
    read: (name?: string) =>
      buildCzNsSbirkaDecision({
        postId: "1",
        detailHtml: `<h1>Rozsudek ${name ?? ""} ze dne 20.02.2019, sp. zn. 26 Cdo 4795/2017</h1>`,
      })?.court,
  },
  "cz-regional": {
    name: "Krajský soud v Hradci Králové",
    court: "Krajský soud v Hradci Králové",
    read: (soud?: string) => {
      const result = assembleCzRegionalDecision({
        item: {
          jednaciCislo: "26 Co 43/2026-49",
          ...(soud === undefined ? {} : { soud }),
          datumVydani: "2026-03-11",
        },
        document: null,
        chain: null,
      });
      if (result.type === "built") {
        return result.decision.court;
      }
      return result.type === "unkeyable" ? "" : undefined;
    },
  },
} satisfies Record<string, DocumentEvidence>;

// These sources still lack a source-specific court map or a paired page.
// Remove a key when its evidence is established.
const existingUnproven = [
  "at-asylgh",
  "at-bks",
  "at-bvwg",
  "at-ubas",
  "at-umse",
  "at-vfgh",
  "at-vwgh",
  "br-tjdft",
  "cz-uohs",
  "pl-kio",
  "pl-kis",
  "pl-sn",
  "pl-tk",
  "pl-uodo",
  "pl-uokik",
  "sk-us",
  "sk-nss-index",
  "sk-nss-sentences",
  "at-courts",
  "at-findok",
  "at-lvwg",
  "at-uvs",
  "at-verg",
  "br-tst",
  "cz-isir",
  "cz-ns",
  "cz-nss",
  "cz-us",
  "eu-ecj",
  "hu-bhgy",
  "pl-courts",
  "pl-ncourt",
  "pl-nsa",
  "sk-courts",
  "uk-fcl",
  "us-courtlistener",
] as const satisfies readonly SourceRegistrationKey[];

type SingleAuthority = Exclude<
  SourceRegistrationKey,
  (typeof existingUnproven)[number] | keyof typeof documentEvidence
>;

const singleAuthority = {
  "es-tc-boe": "single-authority",
  "it-constitutional": "single-authority",
  "coe-echr": "single-authority",
} as const satisfies Record<SingleAuthority, "single-authority">;

test("every authority has independent evidence or an existing exception", () => {
  expect(
    [
      ...Object.keys(singleAuthority),
      ...Object.keys(documentEvidence),
      ...existingUnproven,
    ].toSorted(),
  ).toEqual(
    listSourceRegistrations()
      .map(({ key }) => key)
      .toSorted(),
  );
  for (const { key } of listSourceRegistrations()) {
    if (Object.hasOwn(singleAuthority, key)) {
      expect(new Set(Object.values(manifests[key].ecliCourtCodes)).size).toBe(
        1,
      );
    }
  }
});

test.each(Object.values(documentEvidence))(
  "document-evidence for $court disappears with the printed name",
  ({ name, court, read }: DocumentEvidence) => {
    expect(read(name)).toBe(court);
    expect(read("")).toBe("");
    expect(read()).toBe("");
  },
);

// Count sites as well as sources so another fallback in a listed adapter fails.
// Remove each entry when its last default goes away.
const existingDefaults = {
  "cz-uohs": 3, // Fixed authority labels, without a manifest court code.
  "cz-ns": 1,
  "cz-nss": 1,
  "cz-us": 2,
  "br-tst": 1, // Quarantined listing only.
};

test("mixed and unproven collections have no new publisher defaults", async () => {
  const sources = listSourceRegistrations();
  const defaults = await Promise.all(
    sources.map(async ({ key }) => {
      if (Object.hasOwn(singleAuthority, key)) {
        return [];
      }
      const local = Bun.file(
        new URL(
          key === "us-courtlistener" ? "courtlistener/import.ts" : `${key}.ts`,
          import.meta.url,
        ),
      );
      const file = (await local.exists())
        ? local
        : Bun.file(
            new URL(import.meta.resolve(`@stll/case-law-adapters/${key}`)),
          );
      const source = await file.text();
      const sites = source.match(
        /\bpublisherCourt\s*:(?!\s*"")|(?<!`)\bcourt\s*[:=]\s*[^,;\n]*(?:\.publisher\b|\b[A-Z_]*PUBLISHER_COURT\b|\?\?\s*["'][^"'\n])/gu,
      );
      return sites ? [[key, sites.length] as const] : [];
    }),
  );
  expect(Object.fromEntries(defaults.flat())).toEqual(existingDefaults);
});
