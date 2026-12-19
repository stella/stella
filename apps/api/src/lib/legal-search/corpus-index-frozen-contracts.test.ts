import { panic } from "better-result";
import { expect, test } from "bun:test";

import {
  CASE_LAW_JURISDICTIONS,
  type CaseLawJurisdiction,
} from "@stll/api-contract/case-law-jurisdictions";

import { toSafeId } from "@/api/lib/branded-types";
import {
  corpusIndexGroupConfig,
  corpusIndexGroupContractForJurisdiction,
} from "@/api/lib/legal-search/corpus-index-group-contract";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexContractDigest,
  type CorpusIndexManifest,
  corpusIndexManifestCoversJurisdiction,
  type CorpusIndexManifestGeneration,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { buildCorpusProjectionDocuments } from "@/api/lib/legal-search/corpus-index-projection-builder";
import {
  type CaseLawProjectionInput,
  deriveCorpusIndexProjectionDescriptor,
  type LegislationV2ProjectionInput,
} from "@/api/lib/legal-search/corpus-index-projection-descriptor";
import { EFFECTIVE_CONSOLIDATION } from "@/api/lib/legal-search/legislation-expression-classification";

const REVISION = toSafeId<"corpusIndexProjectionIntent">(
  "0198e331-e578-7000-8000-000000000001",
);

/** The language a decision of each jurisdiction is sampled in. */
const SAMPLE_LANGUAGE = {
  AUT: "de",
  BRA: "pt",
  COE: "fr",
  CZE: "cs",
  EU: "en",
  GBR: "en",
  HUN: "hu",
  ITA: "it",
  POL: "pl",
  SVK: "sk",
  USA: "en",
} as const satisfies Record<CaseLawJurisdiction, string>;

const PAYLOAD = {
  text: `${"first passage ".repeat(200)}\n\n${"second passage ".repeat(200)}`,
  ast: null,
};

/** A decision text with what a group that reads its keys from it can meet. */
const CITING_PAYLOAD = {
  text: [
    PAYLOAD.text,
    "The claim arises under 42 U.S.C. §§ 2000e-2(a)(1), (b) and 2000e-5(f)(1)(A)-(C).",
    "See 28 U.S.C. § 1915(e)(2)(B)(i), (ii); 20 C.F.R. § 404.1520(a)(4)(v), (g); Treas. Reg. § 1.401(k)-1(a)(4)(iii).",
    "Nothing follows from 5 U.S.C. § 552(b)(6), 100 Stat. 1234.",
  ].join("\n\n"),
  ast: null,
};

/** A decision that fills every optional field a generation may write. */
const decisionOf = (jurisdiction: CaseLawJurisdiction) =>
  ({
    family: "case_law",
    documentId: "0198e331-e578-7000-8000-000000000002",
    sourceId: "0198e331-e578-7000-8000-000000000003",
    jurisdiction,
    language: SAMPLE_LANGUAGE[jurisdiction],
    documentType: "judgment",
    contentHash: "a".repeat(64),
    redistributionEligible: true,
    redacted: false,
    listingOnly: false,
    retired: false,
    provisionKeys: ["eli/cz/sb/2012/89|par_2", "eli/cz/sb/2012/89|par_1"],
    rankingSignals: {
      citationAuthorityBucket: 17,
      languageGroupKey: "ECLI:US:SCOTUS:2029:94731",
      languageGroupShared: true,
    },
    vacatedFrom: null,
    caseNumber: "No. 29-84731",
    identifiers: [{ type: "case_number", value: "No. 29-84731" }],
    identifiersOmitted: 0,
    court: "Supreme Court of the United States",
    courtId: "scotus",
    decisionDate: "2029-06-14",
    ecli: "ECLI:US:SCOTUS:2029:94731",
    metadata: {
      legalSentence: "The notice period runs from delivery.",
      keywords: ["lease", "notice"],
    },
  }) as const satisfies CaseLawProjectionInput;

const ACT = {
  family: "legislation",
  documentId: "0198e331-e578-7000-8000-000000000004",
  sourceId: "0198e331-e578-7000-8000-000000000005",
  jurisdiction: "CZE",
  language: "cs",
  documentType: "act",
  contentHash: "b".repeat(64),
  redistributionEligible: true,
  title: "Občanský zákoník",
  status: "current",
  effectiveDate: "2014-01-01",
  versionValidFrom: "2014-01-01",
  versionValidTo: null,
  eli: "eli/cz/sb/2012/89",
  ...EFFECTIVE_CONSOLIDATION,
} as const satisfies LegislationV2ProjectionInput;

const sampleOf = (manifest: CorpusIndexManifest) => {
  const built = ((): {
    jurisdiction: string;
    fingerprint: unknown;
    documents: ReturnType<typeof buildCorpusProjectionDocuments>;
  }[] => {
    switch (manifest.family) {
      case "case_law":
        return CASE_LAW_JURISDICTIONS.filter((jurisdiction) =>
          corpusIndexManifestCoversJurisdiction(manifest, jurisdiction),
        ).map((jurisdiction) => {
          const input = decisionOf(jurisdiction);
          const contract = corpusIndexGroupContractForJurisdiction(
            manifest,
            jurisdiction,
          );
          const readsText =
            contract.type === "provision_keys_v1" &&
            contract.keySource.type === "us_code_reader";
          return {
            jurisdiction,
            fingerprint: deriveCorpusIndexProjectionDescriptor(manifest, input),
            documents: buildCorpusProjectionDocuments({
              family: "case_law",
              manifest,
              input,
              payload: readsText ? CITING_PAYLOAD : PAYLOAD,
              revision: REVISION,
              projectionEpoch: 1n,
            }),
          };
        });
      case "legislation":
        return [
          {
            jurisdiction: ACT.jurisdiction,
            fingerprint: deriveCorpusIndexProjectionDescriptor(manifest, ACT),
            documents: buildCorpusProjectionDocuments({
              family: "legislation",
              manifest,
              input: ACT,
              payload: PAYLOAD,
              revision: REVISION,
              projectionEpoch: 1n,
            }),
          },
        ];
      default:
        manifest satisfies never;
        return panic(`Unhandled manifest: ${String(manifest)}`);
    }
  })();
  return built.map(({ jurisdiction, fingerprint, documents }) => {
    const contract = corpusIndexGroupContractForJurisdiction(
      manifest,
      jurisdiction,
    );
    return {
      jurisdiction,
      contract: {
        type: contract.type,
        effectiveDigest:
          contract.type === "base" ? null : contract.effectiveDigest,
        indexConfig: corpusIndexGroupConfig(contract),
      },
      fingerprint,
      documents: documents.isOk()
        ? documents.value
        : panic("The sampled document did not build", documents.error),
    };
  });
};

const frozenContractOf = (manifest: CorpusIndexManifest) => {
  const samples = sampleOf(manifest);
  const digestOf = (part: "contract" | "fingerprint" | "documents") =>
    corpusIndexContractDigest(
      samples.map((sample) => [sample.jurisdiction, sample[part]]),
    );
  return {
    groups: digestOf("contract"),
    fingerprints: digestOf("fingerprint"),
    documents: digestOf("documents"),
  };
};

/**
 * What a generation already is to everything built under it, over every
 * jurisdiction it holds: the configuration and effective digest of each group,
 * the fingerprint of one decision and the documents written for it. The
 * manifest digests themselves are pinned in `corpus-index-manifest.test.ts`.
 *
 * An entry moves only for a generation no deployment has registered, or where
 * a shared input deliberately does (a stemmer, the chunker), which re-projects
 * every generation that reads it.
 */
const FROZEN_CONTRACTS = {
  case_law_v5: {
    groups: "c36529b77e653a6051d57fa1085e6f134e5de62bae0e287c9495778d1e2932b0",
    fingerprints:
      "ccbcf42e7c698f57be5f4f13e5d07c1482db3f3218584cf387aa145946916d38",
    documents:
      "fc9ddcd3aabb39c2cc53fab0ec82f1857f65a1e77fe79a8408f054d356d5c3ee",
  },
  case_law_v6: {
    groups: "f8df7c8680bd2dca589d6f5be5a755373311404c5c179ee507c74352923a2531",
    fingerprints:
      "3adafa84266ddb9d908f8b6b7de9d4ab22d1c84c65131bdfa47ab929c4d5243e",
    documents:
      "8a7fc96884da5340e56e95c105b3e7006e25b23866a278d53129d9af3808d20e",
  },
  case_law_v7: {
    groups: "3235e8c546f18adb7348022f19367c3209fe02bb8f99bdd133bd26007b83e58d",
    fingerprints:
      "36d57dcddc073a5bed5fe12000449f2a2abf0fd3bd5e77bce9204ac2866dbc7e",
    documents:
      "9cf6258a41ad5c5f8bdba7e70942e3fc49c60b537685d6d09c6b6a65bab7b4dd",
  },
  case_law_v8: {
    groups: "2330be8fd394bc7c52e5820d08164e7ad0a76c20e7f417eabaa9d010df619dce",
    fingerprints:
      "d10cb72a92ed201261d51c27350d9c785ca2bde332627c7c56c7e56c398247ec",
    documents:
      "d4353de9fbf4cfa1ec6032680fb0eb3598c7fe8f1f66bb990e4a5858aadc2e4a",
  },
  case_law_v9: {
    groups: "5ee5e92746b27ebc75f0b6033dad4c8b9de12cf2bb06922bbab53dbfd5afe459",
    fingerprints:
      "8db9dad0f1fe368e87524b6e8a49188e56bb3d7f54cb51a522a34705bc9708a9",
    documents:
      "283533037e10749f56c2de294e52a5da1a0a6d7f3eef94e787c21cc0c5e57325",
  },
  case_law_v10: {
    groups: "18ec6e3bc474401c9250339dcc1311195404cb970438f868dbcd082bdc65ac4c",
    fingerprints:
      "8af737752b652deef9bce195f74c266917a88c59e30cd593f6cb9bff146691d0",
    documents:
      "98c06dbe3a2ada4a16fe3aecdaf82f0c26e376869d85e762cc28c91bb268315c",
  },
  case_law_v11: {
    groups: "b0775a007599603f86c6c739c8340b4c0b6994cb19c0a1ba84ec9010b32cde54",
    fingerprints:
      "ea57ab8457af34bb56a7feef0e9de806f24c056d5dec3697cb2803cec330cd81",
    documents:
      "fb68542b316e77f9d6b9e26e908f47a605fb669e64965d5feba2c18d54b65ae8",
  },
  case_law_v12: {
    groups: "02aad6904415f83ad2a765313fca878ab51476bb696c9122a8679b76a7b1a32c",
    fingerprints:
      "52449c6d0970c7de000bcf361ab5628071d6ff711d8b309dc663055b73c86592",
    documents:
      "01ad7f4e57a505dc5c8ac558fd98e40f5a7193251b0796d9719f2067c289fbe2",
  },
  case_law_v13: {
    groups: "3f2718d86792a4e53e7ef8236d3a544a6bd3600e09bd907c3a79fee001013809",
    fingerprints:
      "101edc5cd59bcf7f48867e81726fb9fdeeeeb3448198b5a069906ac7325dac65",
    documents:
      "045cafa765ed9064ad25e32ce12e37c2ae4ba241568b18b09c7ede62f0729631",
  },
  legislation_v2: {
    groups: "42013b5f1ae0430d68165adf80e2094e438916f75ded71661bdaca7094180384",
    fingerprints:
      "1c47ddfd2421a8e59436a202508f15a9f79cf09cb737e8aa0e927a57a4df05c4",
    documents:
      "fd3bfe049b058182d0a60137941dd9df41af39bc1a17b517206f60795508f605",
  },
  legislation_v3: {
    groups: "39d1a6c01ea98eca1ab0a34e37520aea4fd0555fa6f291106da02c11b5c47f86",
    fingerprints:
      "8b2534c556fdbf11be6b234607489b721eef91248f1e50c0770ab0fdde8fd73a",
    documents:
      "fd3bfe049b058182d0a60137941dd9df41af39bc1a17b517206f60795508f605",
  },
  legislation_v4: {
    groups: "d2d22db43e2bd2caeff66a5a443b7de2c765c6bb2583c0a0eecbd78854d10efb",
    fingerprints:
      "46982381f1192b0d2b7c5ef487c4de2d8139073527b4df622169654dfc910df2",
    documents:
      "a7bc5598c4156dee8d51d7f8ef2db33d023f35134b7ad80eb1d0b6dffbe7248f",
  },
} as const satisfies Record<
  CorpusIndexManifestGeneration,
  ReturnType<typeof frozenContractOf>
>;

test("a sampled decision spans more than its opening passage in every generation", () => {
  for (const manifest of Object.values(CORPUS_INDEX_MANIFESTS)) {
    if (manifest.family !== "case_law") {
      continue;
    }
    for (const { jurisdiction, documents } of sampleOf(manifest)) {
      expect([manifest.generation, jurisdiction, documents.length > 1]).toEqual(
        [manifest.generation, jurisdiction, true],
      );
    }
  }
});

test("every generation keeps the contract, fingerprints and documents it was built with", () => {
  expect(
    Object.fromEntries(
      Object.entries(CORPUS_INDEX_MANIFESTS).map(([generation, manifest]) => [
        generation,
        frozenContractOf(manifest),
      ]),
    ),
  ).toEqual(FROZEN_CONTRACTS);
});

test("the sampled decision of a group that reads its keys carries them on every passage", () => {
  const samples = sampleOf(CORPUS_INDEX_MANIFESTS.case_law_v13).filter(
    ({ jurisdiction }) => jurisdiction === "USA",
  );
  expect(samples).toHaveLength(1);
  for (const document of samples.flatMap(({ documents }) => documents)) {
    expect(document).toHaveProperty(
      "provision_keys",
      expect.arrayContaining([
        "42 U.S.C. 2000e-5|s2000e-5/f/1/C",
        "20 C.F.R. 404.1520|s404.1520/g",
        "5 U.S.C. 552|s552/b/6",
      ]),
    );
  }
});
