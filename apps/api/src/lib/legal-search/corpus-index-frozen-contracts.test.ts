import { panic } from "better-result";
import { expect, test } from "bun:test";

import {
  CASE_LAW_JURISDICTIONS,
  type CaseLawJurisdiction,
} from "@stll/api-contract/case-law-jurisdictions";

import { toSafeId } from "@/api/lib/branded-types";
import { readUsProvisionFilter } from "@/api/lib/case-law/us-provision-filter";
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
import { corpusProjectionDesiredStateHolds } from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { EFFECTIVE_CONSOLIDATION } from "@/api/lib/legal-search/legislation-expression-classification";

const REVISION = toSafeId<"corpusIndexProjectionIntent">(
  "0198e331-e578-7000-8000-000000000001",
);

/** The language a decision of each jurisdiction is sampled in. */
const SAMPLE_LANGUAGE = {
  AUT: "de",
  BRA: "pt",
  ESP: "es",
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
    "See 12 C.F.R. pt. 1026, Supp. I. 10 CFR pt. 2, app. B. 31 CFR ch. V, app. A. 14 CFR pt. 91, SFAR No. 108.",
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
    courtSentences: [],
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
    groups: "67bce130915ecfcc8b3083eb9a04f68914b52ea152def6c14a8892be3f2b21c4",
    fingerprints:
      "d3a2e55c3f315a2e6eb5e82422d5cfd8eaf16968c4f9a747dfda3711f0775585",
    documents:
      "5f494a1ad48a5d9e9012a5b9b72d655f0d4f92786bd38456592ba9b648a55b2e",
  },
  case_law_v6: {
    groups: "4490143d57997b01ea45eb4379f83bb9375f4ff4df2f4dd0ec644f1b02ea5b32",
    fingerprints:
      "b52d1541cdedf570edaaf937123642dddacfd9e6668342e5a9e98fd0ed7ca633",
    documents:
      "3212c7e382255a6cb2faef0894f4ad4a2587e6ad96a7e436231dd852eb7571e5",
  },
  case_law_v7: {
    groups: "6dc1f7c0e814423fbd429c7685e94b2d7c2235ab4992c0195161f6f1effcd6cc",
    fingerprints:
      "69d6b1fd1d8c7ed5397011ce232780ff63337c9a8e5e22c3e1146961cbe0b05f",
    documents:
      "4276b0e29192bb53d8466256114ae21d3f900d028eb195e3c4c4470592361a26",
  },
  case_law_v8: {
    groups: "330f489497850b392ad8a2681ff61dd07b6c3c027014e579158e0598bba66050",
    fingerprints:
      "90a133b258b3672a96a081a581ec8a4a20fc5626f65156e71730ea36b45edecc",
    documents:
      "e51c3b2d22d0cfa515f8f0c45a2f83afe3f400659d1ef7d1f56ec4930e4a774f",
  },
  case_law_v9: {
    groups: "5ee5e92746b27ebc75f0b6033dad4c8b9de12cf2bb06922bbab53dbfd5afe459",
    fingerprints:
      "8db9dad0f1fe368e87524b6e8a49188e56bb3d7f54cb51a522a34705bc9708a9",
    documents:
      "283533037e10749f56c2de294e52a5da1a0a6d7f3eef94e787c21cc0c5e57325",
  },
  case_law_v10: {
    groups: "0676260ec2d41ed61521cfb114492774579049fb7f2f1dd352dc384fa3dd89d5",
    fingerprints:
      "13d1fb0294acd06792b6f92006d5758221a900eed6dc6eded89ae62f55aeced2",
    documents:
      "5fad6985debe2ef6edf8d79d28d3fadcc5cd692dc3cf6d62ccef786d1887c8c7",
  },
  case_law_v11: {
    groups: "78c1c3d59586ae6e1b0f25196757bd568b425afdbff8b374d7572d663fd0ce1c",
    fingerprints:
      "270f59ba6ae9dc71be4d0d7bb0092ee9344867f73d38840a5ae01cddaccc61cd",
    documents:
      "cacb3e3ddca19ddf330c16141916b650813b27e136e6767700241ad1fc7a691b",
  },
  case_law_v12: {
    groups: "02aad6904415f83ad2a765313fca878ab51476bb696c9122a8679b76a7b1a32c",
    fingerprints:
      "52449c6d0970c7de000bcf361ab5628071d6ff711d8b309dc663055b73c86592",
    documents:
      "01ad7f4e57a505dc5c8ac558fd98e40f5a7193251b0796d9719f2067c289fbe2",
  },
  case_law_v13: {
    groups: "7812b58250b8a0843e24913f51266bc7456e191a3b66960868f8b7684a7481af",
    fingerprints:
      "1911701b4541c7c37eccc7c9a8ff3da2f5b269b303959af03578f0dc31820de8",
    documents:
      "99909050875e65ae4242e59c092e60b93481cef8b44981341a9deeffb4ab026d",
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
      "22b48a06282f8b7fdf0f1f307e4b8ae68f96e16a2b487a47e7b728ecec3be5c0",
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
  const appendixTerms = [
    "12 CFR Supplement I to Part 1026",
    "10 CFR Appendix B to Part 2",
    "Appendix A to Chapter V, Title 31",
    "14 CFR pt. 91, SFAR No. 108",
  ].map((text) => {
    const read = readUsProvisionFilter(text);
    return read.type === "resolved" ? read.key : panic(text);
  });
  for (const document of samples.flatMap(({ documents }) => documents)) {
    expect(document).toHaveProperty(
      "provision_keys",
      expect.arrayContaining([
        "42 U.S.C. 2000e-5|s2000e-5/f/1/C",
        "20 C.F.R. 404.1520|s404.1520/g",
        "26 C.F.R. 1.401(k)-1|s1.401(k)-1/a/4/iii",
        "5 U.S.C. 552|s552/b/6",
        ...appendixTerms,
      ]),
    );
  }
});

test("v11 keeps the deployed desired state", () => {
  const descriptor = deriveCorpusIndexProjectionDescriptor(
    CORPUS_INDEX_MANIFESTS.case_law_v11,
    decisionOf("CZE"),
  );
  const deployed = {
    desiredEpoch: 1n,
    desiredAction: "upsert",
    desiredFingerprint:
      "fde9508418359568b3b1b1384c5e313c97dc9125134bd819bc6afaef7b42142b",
    desiredIndexId: "case_law_v11_cze",
  } as const;
  const holds = corpusProjectionDesiredStateHolds(deployed, 1n, descriptor);
  expect(holds).toBe(true);
});
