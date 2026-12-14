/**
 * The contract one physical index group of a generation is created, written
 * and read under: the generation's manifest, or a group contract derived from
 * it.
 *
 * A manifest is immutable and its digest is every existing group's identity,
 * so a group that needs a different mapping cannot say so inside it. A group
 * contract says it beside it instead: an immutable artifact binding the base
 * manifest's digest to the group's effective configuration and to what its
 * projection adds, hashed on its own. Groups under `base` resolve to the
 * manifest unchanged, with no digest of their own, and keep the attestation
 * their generation already has.
 *
 * Which contract a group is under is declared in
 * `caseLawIndexGroupContractAt`, by generation and group, never inferred from
 * an index name.
 * Configuration, projection and query capabilities all resolve through this
 * module, so an index created under a contract is written and read under the
 * same one.
 */

import { panic } from "better-result";

import {
  resolveUsCourt,
  US_COURT_BY_CANONICAL_NAME,
  US_COURT_PARTITION_COUNT,
  US_COURT_PARTITION_KEY_PREFIX,
  US_COURT_PARTITIONS,
  type UsCourtPartition,
} from "@stll/api-contract/us-courts";
import type { RegistryRequestObservation } from "@stll/business-registries/shared/request-observer";
import { US_CODE_READER_REVISION } from "@stll/legal-atlas/us-code-citations";
import {
  US_CODE_SECTION_LIST_DIGEST,
  US_CODE_SECTION_LIST_RELEASE,
} from "@stll/legal-atlas/us-code-section-list";
import { US_REGULATION_DASHED_PARTS } from "@stll/legal-atlas/us-regulation-parts";

import { usKeyBuilderDigest } from "@/api/lib/case-law/us-provision-keys";
import {
  CASE_LAW_INDEX_GROUPS_REQUIRE_ENROLLMENT,
  type CaseLawIndexGroup,
  caseLawIndexGroupAt,
  caseLawIndexGroupContractAt,
  caseLawIndexGroupCountriesAt,
  caseLawIndexGroupNamesAt,
  caseLawIndexGroupProvisionKeySource,
  type CorpusIndexGroupContractVersion,
  isCaseLawIndexGroup,
} from "@/api/lib/legal-search/case-law-index-groups";
import type {
  CorpusIndexClient,
  CorpusIndexError,
} from "@/api/lib/legal-search/corpus-index-client";
import {
  type CorpusIndexConfig,
  PROVISION_KEYS_FIELD,
} from "@/api/lib/legal-search/corpus-index-config";
import {
  CASE_LAW_OPENING_PARTITION_COUNT,
  CASE_LAW_OPENING_PARTITION_KEY,
  corpusIndexConfigWithId,
  corpusIndexContractDigest,
  corpusIndexIdFromManifest,
  type CorpusIndexManifest,
  corpusIndexManifestCoversJurisdiction,
  corpusIndexManifestDigest,
  corpusIndexManifestScopeJurisdictions,
  type CorpusIndexRoute,
  corpusIndexRoute,
  requireCorpusIndexIdForManifest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { CORPUS_READ_TARGET_IDENTITY_LENGTH } from "@/api/lib/legal-search/corpus-search-cursor";
import { deepFreeze } from "@/api/lib/legal-search/deep-freeze";
import { caseLawCorpusGenerationOrder } from "@/api/lib/legal-search/index-naming";

/** The index field a court-partitioned group routes its splits by. */
export const COURT_PARTITION_FIELD = "court_partition";

/** The field whose tag the partition replaces; it stays indexed and fast. */
const COURT_FIELD = "court";

/**
 * What a `court_partition_v1` projection writes beyond the base projection:
 * the court's partition on every passage, derived from the stored court id.
 */
const COURT_PARTITION_PROJECTION_EXTENSION = "court-partition-every-passage-v1";

/**
 * What a `provision_keys_v1` projection writes beyond the base projection: the
 * keys of the provisions the decision cites on every passage.
 */
const PROVISION_KEYS_PROJECTION_EXTENSION = "provision-keys-every-passage-v1";

/**
 * What the US reader's keys depend on beyond the decision's text: how it is
 * read, the lists it is read against (the Code's sections, the parts of the
 * regulations with dashed ones), and how keys are built from what was read.
 * All are part of the group's contract, so keys made two ways never share an
 * index. A list from a newer release of either code is thus another contract,
 * and needs an index built anew.
 */
type UsCodeReaderKeySource = {
  type: "us_code_reader";
  readerRevision: typeof US_CODE_READER_REVISION;
  sectionList: {
    releasePoint: typeof US_CODE_SECTION_LIST_RELEASE;
    digest: typeof US_CODE_SECTION_LIST_DIGEST;
  };
  regulationParts: {
    date: typeof US_REGULATION_DASHED_PARTS.date;
    digest: typeof US_REGULATION_DASHED_PARTS.digest;
  };
  keyBuilderDigest: string;
};

/**
 * Where a `provision_keys_v1` group's keys come from: the provision links
 * recorded for a decision, which its projection input carries, or the US
 * reader over the text the builder is given.
 */
type ProvisionKeySource = { type: "recorded_links" } | UsCodeReaderKeySource;

type UnindexedConfig = Omit<CorpusIndexConfig, "index_id">;
type FieldMapping = CorpusIndexConfig["doc_mapping"]["field_mappings"][number];

/**
 * The immutable artifact a `court_partition_v1` group is bound to. Its digest
 * is the group's effective-contract digest: what an enrollment records, what
 * a projection fingerprint and a cursor carry, and what an operator attests a
 * physical index against.
 */
type CourtPartitionContractArtifact = {
  contract: "court_partition_v1";
  family: "case_law";
  generation: string;
  indexGroup: string;
  baseManifestDigest: string;
  indexConfig: UnindexedConfig;
  partition: {
    field: typeof COURT_PARTITION_FIELD;
    courtDirectory: "USA";
    keyPrefix: typeof US_COURT_PARTITION_KEY_PREFIX;
    hash: "sha256-first-byte-mod";
    count: typeof US_COURT_PARTITION_COUNT;
    values: readonly UsCourtPartition[];
  };
  projectionExtension: typeof COURT_PARTITION_PROJECTION_EXTENSION;
};

/**
 * The immutable artifact a `provision_keys_v1` group is bound to, with the
 * same role as the court partition's: its digest is the group's
 * effective-contract digest.
 */
type ProvisionKeysContractArtifact = {
  contract: "provision_keys_v1";
  family: "case_law";
  generation: string;
  indexGroup: string;
  baseManifestDigest: string;
  indexConfig: UnindexedConfig;
  provisionKeys: {
    field: typeof PROVISION_KEYS_FIELD;
    keyFormat: "work-identifier-pipe-anchor-prefix";
    /** Absent for recorded links (`artifactKeySource`). */
    source?: UsCodeReaderKeySource;
  };
  projectionExtension: typeof PROVISION_KEYS_PROJECTION_EXTENSION;
};

type GroupContractCommon = {
  manifest: CorpusIndexManifest;
  indexGroup: string;
  indexId: string;
  /** The configuration the group's physical index is created with. */
  indexConfig: UnindexedConfig;
};

type BaseGroupContract = GroupContractCommon & { type: "base" };

export type CourtPartitionGroupContract = GroupContractCommon & {
  type: "court_partition_v1";
  artifact: CourtPartitionContractArtifact;
  effectiveDigest: string;
};

export type ProvisionKeysGroupContract = GroupContractCommon & {
  type: "provision_keys_v1";
  keySource: ProvisionKeySource;
  artifact: ProvisionKeysContractArtifact;
  effectiveDigest: string;
};

export type CorpusIndexGroupContract =
  BaseGroupContract | CourtPartitionGroupContract | ProvisionKeysGroupContract;

/** A group contract other than the manifest's own. */
export type EnrolledGroupContract = Exclude<
  CorpusIndexGroupContract,
  BaseGroupContract
>;

const courtPartitionField = (): FieldMapping => ({
  name: COURT_PARTITION_FIELD,
  type: "text",
  tokenizer: "raw",
  indexed: true,
  stored: false,
  fast: false,
  record: "basic",
  fieldnorms: false,
});

/**
 * The base configuration with `court` taken out of the tag fields and the
 * partition field mapped, tagged and set as the partition key. `court` keeps
 * its mapping exactly: indexed and raw for the exact filter, fast for facets.
 * Everything else, other tags and the default search fields included, is the
 * base's.
 */
const courtPartitionIndexConfig = (base: UnindexedConfig): UnindexedConfig => {
  const mapping = base.doc_mapping;
  const court =
    mapping.field_mappings.find(({ name }) => name === COURT_FIELD) ??
    panic("Court partition contract needs a mapped court field");
  if (court.tokenizer !== "raw" || !court.indexed || !court.fast) {
    return panic("Court partition contract needs a raw, indexed, fast court");
  }
  if (
    mapping.field_mappings.some(({ name }) => name === COURT_PARTITION_FIELD)
  ) {
    return panic("Base configuration already maps the court partition field");
  }
  // A base that already partitions (opening passages in splits of their own)
  // keeps that split: the court partition is composed with it, multiplying
  // the partitions.
  const opening = basePartition(mapping.partition_key);
  const partitionKey =
    opening.key === null
      ? COURT_PARTITION_FIELD
      : `${COURT_PARTITION_FIELD},${opening.key}`;
  // The engine coalesces partitions past this bound, which would silently
  // mix buckets back together.
  if (
    (mapping.max_num_partitions ?? 0) <=
    US_COURT_PARTITION_COUNT * opening.count
  ) {
    return panic("Court partition count exceeds the engine partition bound");
  }
  const config = structuredClone(base);
  return {
    ...config,
    doc_mapping: {
      ...config.doc_mapping,
      field_mappings: [
        ...config.doc_mapping.field_mappings,
        courtPartitionField(),
      ],
      tag_fields: [
        ...config.doc_mapping.tag_fields.filter(
          (field) => field !== COURT_FIELD,
        ),
        COURT_PARTITION_FIELD,
      ],
      partition_key: partitionKey,
    },
  };
};

/** The base's own partition key and how many partitions it makes. */
const basePartition = (
  key: string | null | undefined,
): { key: string | null; count: number } => {
  switch (key) {
    case undefined:
    case null:
      return { key: null, count: 1 };
    case CASE_LAW_OPENING_PARTITION_KEY:
      return { key, count: CASE_LAW_OPENING_PARTITION_COUNT };
    default:
      return panic(`Court partition contract cannot compose with ${key}`);
  }
};

const provisionKeysField = (): FieldMapping => ({
  name: PROVISION_KEYS_FIELD,
  type: "array<text>",
  tokenizer: "raw",
  indexed: true,
  stored: false,
  fast: false,
  record: "basic",
  fieldnorms: false,
});

/**
 * The base configuration with the provision keys field mapped. Nothing else
 * changes: the field is a raw keyword matched by exact term, so it is neither
 * a tag, a default search field nor a partition key.
 */
const provisionKeysIndexConfig = (base: UnindexedConfig): UnindexedConfig => {
  if (
    base.doc_mapping.field_mappings.some(
      ({ name }) => name === PROVISION_KEYS_FIELD,
    )
  ) {
    return panic("Base configuration already maps the provision keys field");
  }
  const config = structuredClone(base);
  return {
    ...config,
    doc_mapping: {
      ...config.doc_mapping,
      field_mappings: [
        ...config.doc_mapping.field_mappings,
        provisionKeysField(),
      ],
    },
  };
};

/** The grouped generation order of a case-law manifest. */
const caseLawGroupedOrder = (
  manifest: Extract<CorpusIndexManifest, { family: "case_law" }>,
): number =>
  caseLawCorpusGenerationOrder(manifest.generation) ??
  panic(`Not a case-law generation: ${manifest.generation}`);

/**
 * The groups a case-law generation holds, in declaration order: the groups of
 * the generation's own order that hold at least one jurisdiction it covers. A
 * group of a later order is not one of its groups at all, so no read, no
 * enrollment and no attestation of this generation names it.
 */
export const caseLawManifestGroups = (
  manifest: Extract<CorpusIndexManifest, { family: "case_law" }>,
): readonly CaseLawIndexGroup[] => {
  const order = caseLawGroupedOrder(manifest);
  return caseLawIndexGroupNamesAt(order).filter((group) =>
    caseLawIndexGroupCountriesAt(order, group).some((jurisdiction) =>
      corpusIndexManifestCoversJurisdiction(manifest, jurisdiction),
    ),
  );
};

/**
 * The physical indexes a legislation generation consists of, in declaration
 * order of the countries it records, or null when it takes any country.
 */
export const recordedLegislationIndexIds = (
  manifest: Extract<CorpusIndexManifest, { family: "legislation" }>,
): readonly string[] | null =>
  corpusIndexManifestScopeJurisdictions(manifest)?.map((country) =>
    corpusIndexIdFromManifest(manifest, country),
  ) ?? null;

const groupIndexId = (
  manifest: CorpusIndexManifest,
  indexGroup: string,
): string => {
  switch (manifest.family) {
    case "case_law": {
      if (!isCaseLawIndexGroup(indexGroup)) {
        return panic(`Undeclared case-law index group: ${indexGroup}`);
      }
      const member =
        caseLawIndexGroupCountriesAt(
          caseLawGroupedOrder(manifest),
          indexGroup,
        ).at(0) ?? panic(`Index group without members: ${indexGroup}`);
      return corpusIndexIdFromManifest(manifest, member);
    }
    case "legislation":
      return corpusIndexIdFromManifest(manifest, indexGroup);
    default:
      manifest satisfies never;
      return panic(`Unhandled manifest: ${String(manifest)}`);
  }
};

const courtPartitionContract = (
  manifest: Extract<CorpusIndexManifest, { family: "case_law" }>,
  indexGroup: CaseLawIndexGroup,
  indexId: string,
): CourtPartitionGroupContract => {
  const indexConfig = courtPartitionIndexConfig(manifest.engine.indexConfig);
  const artifact: CourtPartitionContractArtifact = {
    contract: "court_partition_v1",
    family: manifest.family,
    generation: manifest.generation,
    indexGroup,
    baseManifestDigest: corpusIndexManifestDigest(manifest),
    indexConfig,
    partition: {
      field: COURT_PARTITION_FIELD,
      courtDirectory: "USA",
      keyPrefix: US_COURT_PARTITION_KEY_PREFIX,
      hash: "sha256-first-byte-mod",
      count: US_COURT_PARTITION_COUNT,
      values: [...US_COURT_PARTITIONS],
    },
    projectionExtension: COURT_PARTITION_PROJECTION_EXTENSION,
  };
  return {
    type: "court_partition_v1",
    manifest,
    indexGroup,
    indexId,
    indexConfig,
    artifact,
    effectiveDigest: corpusIndexContractDigest(artifact),
  };
};

const provisionKeySourceOf = (
  indexGroup: CaseLawIndexGroup,
): ProvisionKeySource => {
  const kind = caseLawIndexGroupProvisionKeySource(indexGroup);
  switch (kind) {
    case "recorded_links":
      return { type: kind };
    case "us_code_reader":
      return {
        type: kind,
        readerRevision: US_CODE_READER_REVISION,
        sectionList: {
          releasePoint: US_CODE_SECTION_LIST_RELEASE,
          digest: US_CODE_SECTION_LIST_DIGEST,
        },
        regulationParts: {
          date: US_REGULATION_DASHED_PARTS.date,
          digest: US_REGULATION_DASHED_PARTS.digest,
        },
        keyBuilderDigest: usKeyBuilderDigest(),
      };
    case null:
      return panic(`Index group without a provision key source: ${indexGroup}`);
    default:
      kind satisfies never;
      return panic(`Unhandled provision key source: ${String(kind)}`);
  }
};

/**
 * The key source as the artifact states it. Recorded links are the source an
 * artifact names none for: groups enrolled before a second source existed are
 * identified by that digest.
 */
const artifactKeySource = (
  source: ProvisionKeySource,
): { source?: UsCodeReaderKeySource } =>
  source.type === "recorded_links" ? {} : { source };

const provisionKeysContract = (
  manifest: Extract<CorpusIndexManifest, { family: "case_law" }>,
  indexGroup: CaseLawIndexGroup,
  indexId: string,
): ProvisionKeysGroupContract => {
  const indexConfig = provisionKeysIndexConfig(manifest.engine.indexConfig);
  const keySource = provisionKeySourceOf(indexGroup);
  const artifact: ProvisionKeysContractArtifact = {
    contract: "provision_keys_v1",
    family: manifest.family,
    generation: manifest.generation,
    indexGroup,
    baseManifestDigest: corpusIndexManifestDigest(manifest),
    indexConfig,
    provisionKeys: {
      field: PROVISION_KEYS_FIELD,
      keyFormat: "work-identifier-pipe-anchor-prefix",
      ...artifactKeySource(keySource),
    },
    projectionExtension: PROVISION_KEYS_PROJECTION_EXTENSION,
  };
  return {
    type: "provision_keys_v1",
    manifest,
    indexGroup,
    indexId,
    indexConfig,
    keySource,
    artifact,
    effectiveDigest: corpusIndexContractDigest(artifact),
  };
};

const resolveUncached = (
  manifest: CorpusIndexManifest,
  indexGroup: string,
): CorpusIndexGroupContract => {
  const indexId = groupIndexId(manifest, indexGroup);
  const base: BaseGroupContract = {
    type: "base",
    manifest,
    indexGroup,
    indexId,
    indexConfig: manifest.engine.indexConfig,
  };
  if (manifest.family !== "case_law" || !isCaseLawIndexGroup(indexGroup)) {
    return base;
  }
  const version = caseLawIndexGroupContractAt(
    caseLawGroupedOrder(manifest),
    indexGroup,
  );
  switch (version) {
    case "base":
      return base;
    case "court_partition_v1":
      return courtPartitionContract(manifest, indexGroup, indexId);
    case "provision_keys_v1":
      return provisionKeysContract(manifest, indexGroup, indexId);
    default:
      version satisfies never;
      return panic(`Unhandled group contract: ${String(version)}`);
  }
};

const contractCache = new WeakMap<
  CorpusIndexManifest,
  Map<string, CorpusIndexGroupContract>
>();

/** The contract `indexGroup` of `manifest`'s generation is under. */
export const resolveCorpusIndexGroupContract = ({
  manifest,
  indexGroup,
}: {
  manifest: CorpusIndexManifest;
  indexGroup: string;
}): CorpusIndexGroupContract => {
  const byGroup =
    contractCache.get(manifest) ?? new Map<string, CorpusIndexGroupContract>();
  contractCache.set(manifest, byGroup);
  const cached = byGroup.get(indexGroup);
  if (cached !== undefined) {
    return cached;
  }
  const contract = deepFreeze(resolveUncached(manifest, indexGroup));
  byGroup.set(indexGroup, contract);
  return contract;
};

/** The contract of the group a jurisdiction's documents are written to. */
export const corpusIndexGroupContractForJurisdiction = (
  manifest: CorpusIndexManifest,
  jurisdiction: string,
): CorpusIndexGroupContract =>
  resolveCorpusIndexGroupContract({
    manifest,
    indexGroup:
      manifest.family === "case_law"
        ? caseLawIndexGroupAt(caseLawGroupedOrder(manifest), jurisdiction)
        : jurisdiction.toLowerCase(),
  });

/** The contract of the group `indexId` names: every id is its generation's and group's. */
const corpusIndexGroupContractOfIndex = (
  manifest: CorpusIndexManifest,
  indexId: string,
): CorpusIndexGroupContract =>
  resolveCorpusIndexGroupContract({
    manifest,
    indexGroup: requireCorpusIndexIdForManifest(manifest, indexId).slice(
      `${manifest.generation}_`.length,
    ),
  });

/**
 * The groups of `manifest` under a contract of their own, each of which must
 * be enrolled and attested before it is read or written.
 */
export const enrolledCorpusIndexGroupContracts = (
  manifest: CorpusIndexManifest,
): EnrolledGroupContract[] => {
  if (manifest.family !== "case_law") {
    return [];
  }
  return caseLawManifestGroups(manifest).flatMap((indexGroup) => {
    const contract = resolveCorpusIndexGroupContract({ manifest, indexGroup });
    return contract.type === "base" ? [] : [contract];
  });
};

/**
 * What a continuation cursor must agree with the read about. A scoped read of
 * a group under its manifest's contract binds nothing, so its cursor keeps the
 * form it always had. Any other read binds the exact indexes it reaches and
 * the effective digest of every enrolled one: a group joining or leaving a
 * generation-wide read, or a replacement contract, changes the identity.
 */
const readTargetIdentity = (
  manifest: CorpusIndexManifest,
  reached: readonly ReachedIndex[],
): string =>
  corpusIndexContractDigest({
    generation: manifest.generation,
    indexes: reached.map(({ contract, name, reach }) => ({
      name,
      reach,
      ...(contract.type === "base"
        ? {}
        : { effectiveDigest: contract.effectiveDigest }),
    })),
  }).slice(0, CORPUS_READ_TARGET_IDENTITY_LENGTH);

/**
 * How a read names one group's index: `exact` by its id, or `bridged` by the
 * pattern over its id (`corpusIndexReadTarget`).
 */
type ReachedIndex = {
  contract: CorpusIndexGroupContract;
  name: string;
  reach: "exact" | "bridged";
};

export type CorpusIndexReadTarget = {
  route: CorpusIndexRoute;
  /** The contract of the one index a scoped read reaches; null when global. */
  contract: CorpusIndexGroupContract | null;
  /** What a continuation cursor binds (`readTargetIdentity`). */
  cursorTarget: string | null;
};

export type CorpusIndexReadTargetResolution =
  | { type: "ready"; target: CorpusIndexReadTarget }
  | { type: "unready"; contract: EnrolledGroupContract };

/**
 * The groups under their manifest's contract a generation was created with.
 * The manifest records them (`route.byJurisdiction`), and their indexes exist
 * for as long as the generation is active.
 */
const createdCaseLawBaseGroups = (
  manifest: Extract<CorpusIndexManifest, { family: "case_law" }>,
): ReadonlySet<string> =>
  new Set(
    Object.values(manifest.route.byJurisdiction).filter(
      (indexGroup) =>
        resolveCorpusIndexGroupContract({ manifest, indexGroup }).type ===
        "base",
    ),
  );

/**
 * A group the registry records an index for, with the digest its index is
 * attested against. Two kinds: a group under a contract of its own
 * (`enrolledCorpusIndexGroupContracts`), attested against its effective
 * digest before anything reads or writes it; and a group under its manifest's
 * contract declared after the generation was created, which the manifest
 * cannot say has an index, attested against the manifest digest once it does.
 * The second kind is recorded only for generation-wide reads to reach it; its
 * scoped reads and its writes never wait on the registry, as before.
 */
export type RegisteredCorpusIndexGroup = {
  manifest: CorpusIndexManifest;
  indexGroup: string;
  indexId: string;
  contractVersion: "base" | CorpusIndexGroupContractVersion;
  effectiveDigest: string;
};

const registeredGroupOf = (
  contract: CorpusIndexGroupContract,
): RegisteredCorpusIndexGroup => ({
  manifest: contract.manifest,
  indexGroup: contract.indexGroup,
  indexId: contract.indexId,
  contractVersion: contract.type,
  effectiveDigest:
    contract.type === "base"
      ? corpusIndexManifestDigest(contract.manifest)
      : contract.effectiveDigest,
});

/** Every group of `manifest` the registry may record. */
export const registeredCorpusIndexGroups = (
  manifest: CorpusIndexManifest,
): RegisteredCorpusIndexGroup[] => {
  if (manifest.family !== "case_law") {
    return [];
  }
  const created = createdCaseLawBaseGroups(manifest);
  return caseLawManifestGroups(manifest).flatMap((indexGroup) => {
    const contract = resolveCorpusIndexGroupContract({ manifest, indexGroup });
    return contract.type === "base" && created.has(indexGroup)
      ? []
      : [registeredGroupOf(contract)];
  });
};

type CorpusIndexReadTargetOptions = {
  manifest: CorpusIndexManifest;
  jurisdiction: string | undefined;
  /** Registered groups whose current digest is attested. */
  attestedGroups: ReadonlySet<string>;
  /** Registered groups with an enrollment row, attested or not. */
  enrolledGroups: ReadonlySet<string>;
};

/**
 * The physical indexes a read reaches.
 *
 * A scoped read reaches its group's index, and only once that group is
 * attested if it is enrolled. A generation-wide case-law read names a bounded
 * set, by exact id wherever the index is known: the base groups the
 * generation was created with, and every registered group once attested
 * (`RegisteredCorpusIndexGroup`; attestation proves its index). An exact id
 * reaches nothing else named like it (a shadow or a stray index), and a group
 * without an index is left out rather than failing the read. Legislation
 * enrolls no group and keeps its wildcard.
 *
 * One bridge: a base group declared after the generation was created, with no
 * enrollment row yet, is named by the pattern over its own id, which reaches
 * its index if one was provisioned and skips it if not. The bridge ends once
 * the group is enrolled: from then on only its exact id counts, and only
 * while attested.
 */
export const corpusIndexReadTarget = ({
  manifest,
  jurisdiction,
  attestedGroups,
  enrolledGroups,
}: CorpusIndexReadTargetOptions): CorpusIndexReadTargetResolution => {
  if (jurisdiction !== undefined) {
    if (!corpusIndexManifestCoversJurisdiction(manifest, jurisdiction)) {
      return panic(
        `${manifest.generation} does not hold ${jurisdiction}: it is read through the generation that does`,
      );
    }
    const contract = corpusIndexGroupContractForJurisdiction(
      manifest,
      jurisdiction,
    );
    if (contract.type !== "base" && !attestedGroups.has(contract.indexGroup)) {
      return { type: "unready", contract };
    }
    const route = corpusIndexRoute(manifest, jurisdiction);
    return {
      type: "ready",
      target: {
        route,
        contract,
        cursorTarget:
          contract.type === "base"
            ? null
            : readTargetIdentity(manifest, [
                { contract, name: route.indexId, reach: "exact" },
              ]),
      },
    };
  }
  if (manifest.family !== "case_law") {
    return {
      type: "ready",
      target: {
        route: corpusIndexRoute(manifest, undefined),
        contract: null,
        cursorTarget: null,
      },
    };
  }
  const created = createdCaseLawBaseGroups(manifest);
  const reached = caseLawManifestGroups(manifest).flatMap(
    (indexGroup): ReachedIndex[] => {
      const contract = resolveCorpusIndexGroupContract({
        manifest,
        indexGroup,
      });
      const exact = {
        contract,
        name: contract.indexId,
        reach: "exact",
      } as const;
      if (contract.type === "base" && created.has(indexGroup)) {
        return [exact];
      }
      if (
        contract.type === "base" &&
        !enrolledGroups.has(indexGroup) &&
        !CASE_LAW_INDEX_GROUPS_REQUIRE_ENROLLMENT.includes(indexGroup)
      ) {
        return [{ contract, name: `${contract.indexId}*`, reach: "bridged" }];
      }
      return attestedGroups.has(indexGroup) ? [exact] : [];
    },
  );
  if (reached.length === 0) {
    return panic(`No readable index in ${manifest.generation}`);
  }
  return {
    type: "ready",
    target: {
      route: {
        indexId: reached.map(({ name }) => name).join(","),
        jurisdictionClause: undefined,
      },
      contract: null,
      cursorTarget: readTargetIdentity(manifest, reached),
    },
  };
};

/** The configuration the group's physical index is created with. */
export const corpusIndexGroupConfig = (
  contract: CorpusIndexGroupContract,
): CorpusIndexConfig =>
  corpusIndexConfigWithId(contract.indexConfig, contract.indexId);

/** Whether documents may be written to an index, and why not. */
type CorpusIndexWriteAdmission =
  | { type: "admitted" }
  /** The engine answered, and the index is not its contract's. */
  | { type: "refused"; reason: string }
  /** The engine did not answer. Asking again may admit the same index. */
  | {
      type: "unread";
      reason: string;
      reach: CorpusIndexError["reach"];
      httpStatus: number | null;
    };

/**
 * Whether the live index is the one its contract describes. Asked before
 * anything writes to it in bulk: the merge policy and the split target are
 * outside the digest a generation is registered under, and any setting can be
 * changed on a created index, so only the engine's own configuration says what
 * a build would be written with. A difference refuses, naming the setting, and
 * so does an index that does not exist; a configuration that could not be read
 * proves neither. Only `admitted` lets a caller write.
 */
export const admitCorpusIndexWrites = async ({
  client,
  manifest,
  indexId,
  observer,
}: {
  client: Pick<CorpusIndexClient, "attestIndexConfig">;
  manifest: CorpusIndexManifest;
  indexId: string;
  observer: RegistryRequestObservation;
}): Promise<CorpusIndexWriteAdmission> => {
  const attested = await client.attestIndexConfig(
    corpusIndexGroupConfig(corpusIndexGroupContractOfIndex(manifest, indexId)),
    observer,
  );
  if (attested.isErr()) {
    const { message, reach, status } = attested.error;
    return {
      type: "unread",
      reason: message,
      reach,
      httpStatus: status ?? null,
    };
  }
  switch (attested.value.status) {
    case "matching":
      return { type: "admitted" };
    case "missing":
      return { type: "refused", reason: `corpus index ${indexId} is missing` };
    case "different":
      return {
        type: "refused",
        reason: `corpus index ${indexId} configuration drift at ${attested.value.path}`,
      };
    default:
      attested.value satisfies never;
      return panic("Unhandled corpus index attestation");
  }
};

/**
 * The partitions a court filter adds as a pruning predicate beside its exact
 * court clause, or undefined where it adds none.
 *
 * Only a read whose one target index is court-partitioned may name the
 * partition field: a generation-wide read (`contract` null) spans indexes
 * whose mapping has no such field, and an index created under its manifest's
 * contract does not map it either. The partition never replaces the exact
 * court clause, it only lets the engine skip splits; every document of the
 * court carries it (`requireCourtPartitionIdentity`), so the two clauses match
 * exactly what the court clause alone matches. A name the directory does not
 * carry adds no guessed partition and keeps its exact filter.
 */
export const courtPartitionsForCourtFilter = (
  contract: CorpusIndexGroupContract | null,
  court: string | undefined,
): readonly UsCourtPartition[] | undefined => {
  if (court === undefined || contract?.type !== "court_partition_v1") {
    return undefined;
  }
  const directoryCourt = US_COURT_BY_CANONICAL_NAME.get(court);
  return directoryCourt === undefined
    ? undefined
    : [directoryCourt.courtPartition];
};

export type CourtPartitionIdentity = {
  courtId: string;
  courtPartition: UsCourtPartition;
};

/**
 * The court identity a court-partitioned document is written under: its
 * accepted directory court and that court's partition. The stored court name
 * must be the directory's canonical name for the id, so the exact `court`
 * term and the partition can never name two different courts. Any other
 * state is a row the ingestion boundary should never have written, so it
 * fails the projection rather than guessing a partition.
 */
export const requireCourtPartitionIdentity = ({
  court,
  courtId,
}: {
  court: string;
  courtId: string | null;
}): CourtPartitionIdentity => {
  if (courtId === null) {
    return panic("Court-partitioned document has no court id");
  }
  const resolution = resolveUsCourt(courtId);
  if (resolution.type === "rejected") {
    return panic(
      `Court-partitioned document has a rejected court id: ${courtId}`,
    );
  }
  if (resolution.court.canonicalName !== court) {
    return panic(`Court name does not match the directory for ${courtId}`);
  }
  return { courtId, courtPartition: resolution.court.courtPartition };
};
