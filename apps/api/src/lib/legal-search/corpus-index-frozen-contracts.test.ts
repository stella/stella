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
      // As the engine receives them: a field without a value is not written.
      documents: documents.isOk()
        ? documents.value.map((document) =>
            Object.fromEntries(
              Object.entries(document).filter(
                ([, value]) => value !== undefined,
              ),
            ),
          )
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
    groups: "f40048869f7a6221b99b42072af7ad789607ce3e554a01e524e86ac4d46dfb79",
    fingerprints:
      "62d81cbca4c6280d3af7eedce93f0d8d91d1cf82471177732400d68952d3bec2",
    documents:
      "13bf354fca35025df1229349e074a61931310813e2f8cc21b125ce5f6c0277f3",
  },
  case_law_v6: {
    groups: "4bf9a0966715614c6d43976180192e3470acf0dc246fd3c42a97e69caacf2104",
    fingerprints:
      "d11ee12fd96323cb6aef47d0e898c00935df72cea78028d6f10816af4705fe7d",
    documents:
      "a37e646575b800f42c5b6517ac755b9b0e4c6b1c823813a073f6eaeffacf1201",
  },
  case_law_v7: {
    groups: "711aa4c55da86592e1a678208e48827e52d43fb4d3a89297928e06b85e844d95",
    fingerprints:
      "54b64715900ab83489ccbc1e796b584db4d8556c0150778e1ca161e90194c534",
    documents:
      "8f9837ec3598f3aadccfea58ac120103e9ee195318e44fd3716977369179ff6f",
  },
  case_law_v8: {
    groups: "a2018c75ffdfa7ddb7b04ed84ae4158b56e1b552bfaadd6c717d96995729098c",
    fingerprints:
      "8598d8d213527ae4dd7c56c6482df4cd3daea17166ced62a9b14fdf4dac37082",
    documents:
      "14b5a85c467849cd7bcc8df2488492dbe8d9e81fbf26b3ad2b9b2f73daaf29e2",
  },
  case_law_v9: {
    groups: "5ee5e92746b27ebc75f0b6033dad4c8b9de12cf2bb06922bbab53dbfd5afe459",
    fingerprints:
      "8db9dad0f1fe368e87524b6e8a49188e56bb3d7f54cb51a522a34705bc9708a9",
    documents:
      "283533037e10749f56c2de294e52a5da1a0a6d7f3eef94e787c21cc0c5e57325",
  },
  case_law_v10: {
    groups: "95327242ad1caa3b79038c657974dc42f55ab67ae57a08b220e022661e747fd2",
    fingerprints:
      "f2f49044605e1faf6334546fa7335510568b65168d5c925fa4b5d508a8464f92",
    documents:
      "f97c1780bb1137c362f45e764d821e27efe380acb154d3a12bc91f59998f34a9",
  },
  case_law_v11: {
    groups: "87ef747a004d9311e0a9997fd56b3307d2ecce9d5bf2db0774cd7c9c6649cf44",
    fingerprints:
      "e4e1a01c4985544ec4f0666ba986fa81110346775590c3ae5792df1782278698",
    documents:
      "72e578bf83f883db28afa7d172918a0fe9d550f08683409da000ef0d6d1042c5",
  },
  case_law_v12: {
    groups: "02aad6904415f83ad2a765313fca878ab51476bb696c9122a8679b76a7b1a32c",
    fingerprints:
      "52449c6d0970c7de000bcf361ab5628071d6ff711d8b309dc663055b73c86592",
    documents:
      "01ad7f4e57a505dc5c8ac558fd98e40f5a7193251b0796d9719f2067c289fbe2",
  },
  case_law_v13: {
    groups: "66304af90d4c762f474aa09a4a2d1f6960570a1d1564df6e375b6833ae4f6fb3",
    fingerprints:
      "29a2bef89034cde3654af364ccf2d55df4029263bd51348867b2016a06e11856",
    documents:
      "42da33891ad3c5663d3d81824b3095929be27e9515158fc1bd70231a579a95c2",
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
    groups: "fa2ab7f5f6dd50dbc2b11b2ca03dd23c4df2fd380cd388ce4485847aded3da4f",
    fingerprints:
      "c4035b70c653bd35c4a19aa22bd852bdb8f4014d15ff6db0b8c3071b083f2dc8",
    documents:
      "412761061afd63802613788a2c1605b9aba5c2c8bbdce3e03936bfc4a10e5277",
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
