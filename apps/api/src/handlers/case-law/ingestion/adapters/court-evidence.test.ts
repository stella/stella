import { expect, test } from "bun:test";

import { listSourceRegistrations } from "./adapter-registry";
import type { SourceRegistrationKey } from "./adapter-registry";

type CourtEvidence = "single-authority" | "document-evidence";

const COURT_EVIDENCE = {
  "cz-ns": "document-evidence",
  "cz-nss": "document-evidence",
  "cz-us": "document-evidence",
  "br-tst": "document-evidence",
  "cz-regional": "document-evidence",
  "cz-ns-sbirka": "document-evidence",
  "cz-uohs": "single-authority",
  "sk-courts": "document-evidence",
  "sk-us": "single-authority",
  "pl-courts": "document-evidence",
  "pl-sn": "single-authority",
  "pl-kio": "single-authority",
  "es-tc-boe": "single-authority",
  "pl-tk": "single-authority",
  "pl-nsa": "document-evidence",
  "pl-ncourt": "document-evidence",
  "at-courts": "document-evidence",
  "it-constitutional": "single-authority",
  "at-vfgh": "single-authority",
  "at-vwgh": "single-authority",
  "at-bvwg": "single-authority",
  "at-lvwg": "document-evidence",
  "at-asylgh": "single-authority",
  "at-ubas": "single-authority",
  "at-uvs": "document-evidence",
  "at-verg": "document-evidence",
  "at-umse": "single-authority",
  "at-bks": "single-authority",
  "at-findok": "document-evidence",
  "eu-ecj": "document-evidence",
  "coe-echr": "single-authority",
  "hu-bhgy": "document-evidence",
  "uk-fcl": "document-evidence",
  "pl-kis": "single-authority",
  "pl-uodo": "single-authority",
  "pl-uokik": "single-authority",
  "br-tjdft": "single-authority",
  "cz-isir": "document-evidence",
  "us-courtlistener": "document-evidence",
  "sk-nss-index": "single-authority",
  "sk-nss-sentences": "single-authority",
} as const satisfies Record<SourceRegistrationKey, CourtEvidence>;

// Count sites as well as sources so another fallback in a listed adapter fails.
// Remove each entry when its last default goes away.
const existingDefaults = {
  "cz-ns": 1,
  "cz-nss": 1,
  "cz-us": 2,
  "br-tst": 1, // Quarantined listing only.
};

test("every registered source declares court evidence and mixed collections have no new publisher defaults", async () => {
  const sources = listSourceRegistrations();
  expect(sources.map(({ key }) => key).toSorted()).toEqual(
    Object.keys(COURT_EVIDENCE).toSorted(),
  );
  const defaults = await Promise.all(
    sources.map(async ({ key }) => {
      if (COURT_EVIDENCE[key] === "single-authority") {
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
        /\bpublisherCourt\s*:|\bcourt\s*[:=]\s*[^,;\n]*(?:\.publisher\b|\b[A-Z_]*PUBLISHER_COURT\b)/gu,
      );
      return sites ? [[key, sites.length] as const] : [];
    }),
  );
  expect(Object.fromEntries(defaults.flat())).toEqual(existingDefaults);
});
