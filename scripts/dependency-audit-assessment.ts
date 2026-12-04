// One assessment per advisory, including every vulnerable lockfile resolution.
import { panic, Result, TaggedError } from "better-result";
import nodePath from "node:path";

import { readInstallPolicy } from "./check-stll-quarantine-excludes";
import type { Advisory, BaselineEntry } from "./dependency-audit";

export class AuditAssessmentError extends TaggedError("AuditAssessmentError")<{
  message: string;
}> {}

const invalidAssessment = (message: string): never => {
  throw new AuditAssessmentError({ message });
};

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export type AuditDisposition =
  | {
      status: "fix_available";
      installableVersions: string[];
      quarantinedVersions: InstallableRelease[];
    }
  | {
      status: "fix_in_quarantine";
      package: string;
      installableVersions: [];
      quarantinedVersions: InstallableRelease[];
    }
  | {
      status: "pinned_resolution_blocked";
      pins: string[];
      // Other copies' upstream blockers, still owed after the pins lift.
      blockers: string[];
      patchedVersions: string[];
    }
  | {
      status: "upstream_blocked";
      blockers: string[];
      patchedVersions: string[];
    }
  | { status: "accepted"; acceptance: BaselineEntry };

export type CopyCandidates = { copyPath: string; versions: readonly string[] };

export type AdvisoryAssessment = {
  advisory: Advisory;
  disposition: AuditDisposition;
  acceptance: BaselineEntry | undefined;
  affectedPaths: string[];
  copies: { path: string; version: string }[];
  // Each affected copy's selectable patches. The disposition lists their
  // union; a release in it can still be one a given copy rejects.
  copyCandidates: CopyCandidates[];
  resolutionPaths: {
    copyPath: string;
    resolution: string;
    requirement: string;
    repositoryResolution?: true;
  }[];
  action: string;
};

type AssessAdvisoriesOptions = {
  advisories: readonly Advisory[];
  accepted: readonly BaselineEntry[];
  lockfile: string;
  manifest: unknown;
  versions: ReadonlyMap<string, readonly string[]>;
  quarantinedReleases?: ReadonlyMap<string, readonly InstallableRelease[]>;
};

const validateAcceptance = (
  advisory: Advisory,
  acceptance: BaselineEntry | undefined,
  vulnerablePaths: readonly string[],
): void => {
  if (acceptance === undefined) {
    return;
  }
  if (acceptance.expiresOn === undefined) {
    invalidAssessment(`Acceptance ${advisory.id} requires an expiry`);
  }
  const uncovered = vulnerablePaths.filter(
    (key) => !acceptance.affectedPaths?.includes(key),
  );
  if (uncovered.length > 0) {
    invalidAssessment(
      `Acceptance ${advisory.id} does not cover lockfile paths: ${uncovered.join(", ")}; review scripts/dependency-audit-baseline.json`,
    );
  }
};

type SelectDispositionOptions = {
  advisory: Advisory;
  acceptance: BaselineEntry | undefined;
  blockers: string[];
  patchedVersions: string[];
  selectableVersions: string[];
  pins: ReadonlySet<string>;
  quarantinedByVersion: ReadonlyMap<string, InstallableRelease>;
};
const selectDisposition = ({
  advisory,
  acceptance,
  blockers,
  patchedVersions,
  selectableVersions,
  pins,
  quarantinedByVersion,
}: SelectDispositionOptions): AuditDisposition => {
  const quarantinedPatches = selectableVersions
    .flatMap((version) => {
      const release = quarantinedByVersion.get(version);
      return release === undefined ? [] : [release];
    })
    .toSorted((left, right) => Bun.semver.order(left.version, right.version));
  const installablePatches = selectableVersions.filter(
    (version) => !quarantinedByVersion.has(version),
  );
  const onlyMovableResolutionPins =
    pins.size > 0 &&
    [...pins].every((pin) => /package\.json resolutions\./u.test(pin));
  const quarantinedPatch = quarantinedPatches.at(0);
  if (
    quarantinedPatch !== undefined &&
    installablePatches.length === 0 &&
    blockers.length === 0 &&
    (pins.size === 0 || onlyMovableResolutionPins)
  ) {
    return {
      status: "fix_in_quarantine",
      package: advisory.package,
      installableVersions: [],
      quarantinedVersions: quarantinedPatches,
    };
  }
  if (pins.size > 0 && patchedVersions.length > 0) {
    return {
      status: "pinned_resolution_blocked",
      pins: [...pins],
      blockers,
      patchedVersions,
    };
  }
  if (blockers.length > 0 || patchedVersions.length === 0) {
    return { status: "upstream_blocked", blockers, patchedVersions };
  }
  return acceptance === undefined
    ? {
        status: "fix_available",
        installableVersions: installablePatches,
        quarantinedVersions: quarantinedPatches,
      }
    : { status: "accepted", acceptance };
};

const splitResolution = (resolution: string) => {
  const separator = resolution.indexOf("@", resolution.startsWith("@") ? 1 : 0);
  return {
    name: resolution.slice(0, separator),
    version: resolution.slice(separator + 1),
  };
};

const lockPackages = (lockfile: string) => {
  const parsed: unknown = Bun.JSONC.parse(lockfile);
  if (!record(parsed) || !record(parsed["packages"])) {
    return invalidAssessment(
      "Dependency assessment requires a bun.lock packages object",
    );
  }
  return Object.entries(parsed["packages"]).map(([key, value]) => {
    if (!Array.isArray(value) || typeof value.at(0) !== "string") {
      return invalidAssessment(`Invalid lockfile package ${key}`);
    }
    const details: unknown = value.at(2);
    return {
      key,
      ...splitResolution(value.at(0)),
      details: record(details) ? details : {},
    };
  });
};

// Match Bun's nested package keys rather than attributing a hoisted patched
// copy to a parent that actually resolves a nested vulnerable copy.
type ResolvedKeyOptions = {
  parent: string;
  dependency: string;
  keys: ReadonlySet<string>;
};
// A nested key's package names, keeping each `@scope/name` together.
const keyLocations = (key: string): string[] => {
  const locations: string[] = [];
  let scope: string | undefined;
  for (const segment of key.split("/")) {
    if (segment === "") {
      continue;
    }
    if (scope !== undefined) {
      locations.push(`${scope}/${segment}`);
      scope = undefined;
    } else if (segment.startsWith("@")) {
      scope = segment;
    } else {
      locations.push(segment);
    }
  }
  return locations;
};
const resolvedKey = ({
  parent,
  dependency,
  keys,
}: ResolvedKeyOptions): string | undefined => {
  const locations = keyLocations(parent);
  while (locations.length > 0) {
    const candidate = `${locations.join("/")}/${dependency}`;
    if (keys.has(candidate)) {
      return candidate;
    }
    locations.pop();
  }
  return keys.has(dependency) ? dependency : undefined;
};

// The root manifest plus every workspace manifest bun.lock records. Each one
// owns the copy its name resolves to, as Bun nests `<workspace>/<package>`.
type ManifestSource = {
  owner: string;
  label: string;
  manifest: Record<string, unknown>;
};
const manifestSources = (
  manifest: unknown,
  lockfile: string,
): ManifestSource[] => {
  const parsed: unknown = Bun.JSONC.parse(lockfile);
  const workspaces =
    record(parsed) && record(parsed["workspaces"]) ? parsed["workspaces"] : {};
  return [
    {
      owner: "",
      label: "package.json",
      manifest: record(manifest) ? manifest : {},
    },
    ...Object.entries(workspaces).flatMap(([workspace, entry]) =>
      workspace === "" || !record(entry)
        ? []
        : [
            {
              owner:
                typeof entry["name"] === "string" ? entry["name"] : workspace,
              label: `${workspace}/package.json`,
              manifest: entry,
            },
          ],
    ),
  ];
};

// Requirement fields of a locked package and of a manifest that owns copies.
const PACKAGE_REQUIREMENT_FIELDS = [
  "dependencies",
  "optionalDependencies",
  "peerDependencies",
] as const;
const OWNER_REQUIREMENT_FIELDS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
] as const;
// A manifest owner's requirement that excludes every forward patch of its copy
// is a pin we can lift; a locked package's requirement is an upstream blocker.
type RequirementOwner = {
  key: string;
  label: string;
  details: Record<string, unknown>;
  fields: readonly string[];
  manifest: boolean;
};

// Resolutions and overrides apply to every copy: one that admits no patched
// release is a pin.
const MANIFEST_REQUIREMENT_FIELDS = ["resolutions", "overrides"] as const;
const requirementOwners = (
  packages: ReturnType<typeof lockPackages>,
  sources: readonly ManifestSource[],
): RequirementOwner[] => [
  ...packages.map(({ key, details }) => ({
    key,
    label: key,
    details,
    fields: PACKAGE_REQUIREMENT_FIELDS,
    manifest: false,
  })),
  ...sources.map(({ owner, label, manifest: details }) => ({
    key: owner,
    label,
    details,
    fields: OWNER_REQUIREMENT_FIELDS,
    manifest: true,
  })),
];

type ResolutionPathsOptions = {
  packageName: string;
  packages: ReturnType<typeof lockPackages>;
  owners: readonly RequirementOwner[];
  keys: ReadonlySet<string>;
  repositoryResolutions: ReadonlyMap<string, string>;
};
const repositoryResolutions = (
  manifest: unknown,
): ReadonlyMap<string, string> => {
  if (!record(manifest) || !record(manifest["resolutions"])) {
    return new Map();
  }
  return new Map(
    Object.entries(manifest["resolutions"]).flatMap(([key, value]) =>
      typeof value === "string"
        ? [[keyLocations(key).join("/"), key] as const]
        : [],
    ),
  );
};

type GoverningResolutionOptions = {
  resolutions: ReadonlyMap<string, string>;
  copyPath: string;
  packageName: string;
  parentNames: readonly string[];
};

// A hoisted copy keeps its lockfile key (`joi`) even when a `parent/joi`
// resolution governs it, so the owning parents' paths are checked too; a copy
// shared by several parents can be governed by each of their resolutions.
const governingRepositoryResolutions = ({
  resolutions,
  copyPath,
  packageName,
  parentNames,
}: GoverningResolutionOptions): string[] => [
  ...new Set(
    [
      copyPath,
      ...parentNames.map((parent) => `${parent}/${packageName}`),
      packageName,
    ].flatMap((location) => {
      const resolution = resolutions.get(location);
      return resolution === undefined ? [] : [resolution];
    }),
  ),
];

const dependencyResolutionPaths = ({
  packageName,
  packages,
  owners,
  keys,
  repositoryResolutions: resolutionsByPath,
}: ResolutionPathsOptions): AdvisoryAssessment["resolutionPaths"] =>
  packages
    .filter(({ name }) => name === packageName)
    .flatMap((node) => {
      const parentNames = owners.flatMap((parent) =>
        parent.fields.some((field) => {
          const dependencies = parent.details[field];
          return (
            record(dependencies) &&
            typeof dependencies[packageName] === "string" &&
            resolvedKey({
              parent: parent.key,
              dependency: packageName,
              keys,
            }) === node.key
          );
        })
          ? [packages.find(({ key }) => key === parent.key)?.name ?? parent.key]
          : [],
      );
      const governing = governingRepositoryResolutions({
        resolutions: resolutionsByPath,
        copyPath: node.key,
        packageName,
        parentNames,
      });
      return governing.length === 0
        ? owners.flatMap((parent) => {
            if (
              resolvedKey({
                parent: parent.key,
                dependency: packageName,
                keys,
              }) !== node.key
            ) {
              return [];
            }
            const resolution = `${packages.find(({ key }) => key === parent.key)?.name ?? parent.key}/${packageName}`;
            // An owner can list the package in several fields, and each
            // range constrains the copy.
            return [
              ...new Set(
                parent.fields.flatMap((field) => {
                  const dependencies = parent.details[field];
                  const requirement = record(dependencies)
                    ? dependencies[packageName]
                    : undefined;
                  return typeof requirement === "string" ? [requirement] : [];
                }),
              ),
            ].map((requirement) => ({
              copyPath: node.key,
              resolution,
              requirement,
            }));
          })
        : governing.map((resolution) => ({
            copyPath: node.key,
            resolution,
            requirement: "*",
            repositoryResolution: true,
          }));
    });

type ManifestPinsOptions = {
  sources: readonly ManifestSource[];
  packageName: string;
  forwardPatches: readonly string[];
};
// Judged per locked copy: an override that excludes every forward patch of
// one copy pins it, even when it admits another copy's patch.
const manifestPins = ({
  sources,
  packageName,
  forwardPatches,
}: ManifestPinsOptions): string[] => {
  const pins: string[] = [];
  if (forwardPatches.length === 0) {
    return pins;
  }
  for (const { label, manifest } of sources) {
    for (const field of MANIFEST_REQUIREMENT_FIELDS) {
      if (label === "package.json" && field === "resolutions") {
        continue;
      }
      const entries = manifest[field];
      const requirement = record(entries) ? entries[packageName] : undefined;
      if (typeof requirement !== "string") {
        continue;
      }
      if (
        !forwardPatches.some((version) =>
          Bun.semver.satisfies(version, requirement),
        )
      ) {
        pins.push(`${label} ${field}.${packageName}=${requirement}`);
      }
    }
  }
  return pins;
};

// Recommend forward upgrades only: a safe older release is a downgrade, not a patch.
const patchCandidates = (
  advisory: Advisory,
  published: readonly string[],
  vulnerable: ReturnType<typeof lockPackages>,
) => {
  const safeVersions = published.filter(
    (version) =>
      Bun.semver.satisfies(version, "*") &&
      !Bun.semver.satisfies(version, advisory.vulnerableVersions),
  );
  const upgradesFrom = (locked: string): string[] =>
    safeVersions.filter((version) => Bun.semver.order(version, locked) > 0);
  const oldestLocked =
    vulnerable
      .map(({ version }) => version)
      .toSorted(Bun.semver.order)
      .at(0) ??
    invalidAssessment(`Cannot find an affected version for ${advisory.id}`);
  return { upgradesFrom, patchedVersions: upgradesFrom(oldestLocked) };
};

const hasPackageWideResolution = (
  sources: readonly ManifestSource[],
  packageName: string,
): boolean =>
  sources.some(({ manifest }) =>
    MANIFEST_REQUIREMENT_FIELDS.some((field) => {
      const entries = manifest[field];
      return record(entries) && typeof entries[packageName] === "string";
    }),
  );

type CombineSelectionsOptions = {
  overridden: boolean;
  copyPaths: readonly string[];
  sharedVersions: readonly string[];
  patchedVersions: readonly string[];
  nodeSelections: readonly NodeSelection[];
};

type NodeSelection = {
  copyPath: string;
  label: string;
  versions: readonly string[];
};

type CombinedSelection = {
  versions: string[];
  blockers: string[];
  copyCandidates: CopyCandidates[];
};

const sameMajor = (version: string, locked: string): boolean =>
  version.split(".").at(0) === locked.split(".").at(0);

// An override pins every copy to one release, so its copies must share one
// patch. Otherwise each copy moves within its own requirements, and only a
// copy left without any selectable patch blocks the fix.
const combineSelections = ({
  overridden,
  copyPaths,
  sharedVersions,
  patchedVersions,
  nodeSelections,
}: CombineSelectionsOptions): CombinedSelection => {
  const unselectableNodes = nodeSelections
    .filter(({ versions }) => versions.length === 0)
    .map(({ label }) => label);
  if (overridden) {
    return {
      versions: [...sharedVersions],
      copyCandidates: copyPaths.map((copyPath) => ({
        copyPath,
        versions: sharedVersions,
      })),
      blockers:
        sharedVersions.length === 0
          ? [
              "no single patched release satisfies every affected resolution path",
            ]
          : [],
    };
  }
  return {
    versions: patchedVersions.filter((version) =>
      nodeSelections.some(({ versions }) => versions.includes(version)),
    ),
    copyCandidates: nodeSelections.map(({ copyPath, versions }) => ({
      copyPath,
      versions,
    })),
    blockers:
      unselectableNodes.length > 0
        ? [
            `no patched release satisfies every requirement of ${unselectableNodes.join(", ")}`,
          ]
        : [],
  };
};

export const assessAdvisories = ({
  advisories,
  accepted,
  lockfile,
  manifest,
  versions,
  quarantinedReleases = new Map(),
}: AssessAdvisoriesOptions): AdvisoryAssessment[] => {
  const packages = lockPackages(lockfile);
  const keys = new Set(packages.map(({ key }) => key));
  const sources = manifestSources(manifest, lockfile);
  const resolutions = repositoryResolutions(manifest);
  const owners = requirementOwners(packages, sources);
  return advisories.map((advisory) => {
    if (advisory.vulnerableVersions === "") {
      return invalidAssessment(
        `Cannot assess ${advisory.id}: advisory has no vulnerable range`,
      );
    }
    const installable =
      versions.get(advisory.package) ??
      invalidAssessment(`Missing registry versions for ${advisory.package}`);
    const quarantined = quarantinedReleases.get(advisory.package) ?? [];
    const published = [
      ...installable,
      ...quarantined.map(({ version }) => version),
    ];
    const quarantinedByVersion = new Map(
      quarantined.map((release) => [release.version, release]),
    );
    const vulnerable = packages.filter(
      ({ name, version }) =>
        name === advisory.package &&
        Bun.semver.satisfies(version, advisory.vulnerableVersions),
    );
    if (vulnerable.length === 0) {
      return invalidAssessment(
        `Cannot assess ${advisory.id}: no vulnerable ${advisory.package} resolution in bun.lock`,
      );
    }
    const { upgradesFrom, patchedVersions } = patchCandidates(
      advisory,
      published,
      vulnerable,
    );
    const acceptances = accepted.filter(
      ({ id, package: name }) =>
        id === advisory.id && name === advisory.package,
    );
    if (acceptances.length > 1) {
      return invalidAssessment(
        `Duplicate acceptance for ${advisory.id}/${advisory.package}`,
      );
    }
    const acceptance = acceptances.at(0);
    validateAcceptance(
      advisory,
      acceptance,
      vulnerable.map(({ key }) => key),
    );
    const pins = new Set<string>();
    const blockers: string[] = [];
    const resolutionPaths = dependencyResolutionPaths({
      packageName: advisory.package,
      packages,
      owners,
      keys,
      repositoryResolutions: resolutions,
    });
    let sharedVersions = patchedVersions;
    const nodeSelections: NodeSelection[] = [];
    const overridden = hasPackageWideResolution(sources, advisory.package);
    for (const node of vulnerable) {
      const nodePatches = upgradesFrom(node.version);
      let selectableForNode = nodePatches;
      const nodeResolution = resolutionPaths.find(
        (resolutionPath) =>
          resolutionPath.copyPath === node.key &&
          resolutionPath.repositoryResolution === true,
      )?.resolution;
      for (const pin of manifestPins({
        sources,
        packageName: advisory.package,
        forwardPatches: nodePatches,
      })) {
        pins.add(pin);
      }
      // An override replaces every declared range, so it alone decides this
      // copy: a pin above, or no forward patch at all.
      if (overridden) {
        if (nodePatches.length === 0) {
          blockers.push(
            `${node.key}@${node.version}: no forward patched release`,
          );
        }
        sharedVersions = sharedVersions.filter((version) =>
          selectableForNode.includes(version),
        );
        continue;
      }
      const parents: string[] = [];
      if (nodeResolution !== undefined) {
        parents.push(`package.json resolution ${nodeResolution}`);
      }
      for (const parent of owners) {
        for (const field of parent.fields) {
          const dependencies = parent.details[field];
          const requirement = record(dependencies)
            ? dependencies[advisory.package]
            : undefined;
          if (
            typeof requirement !== "string" ||
            resolvedKey({
              parent: parent.key,
              dependency: advisory.package,
              keys,
            }) !== node.key
          ) {
            continue;
          }
          if (nodeResolution !== undefined) {
            continue;
          }
          parents.push(
            `${parent.label} requires ${advisory.package} ${requirement}`,
          );
          selectableForNode = selectableForNode.filter((version) =>
            Bun.semver.satisfies(version, requirement),
          );
          if (
            nodePatches.some((version) =>
              Bun.semver.satisfies(version, requirement),
            )
          ) {
            continue;
          }
          if (parent.manifest && nodePatches.length > 0) {
            pins.add(
              `${parent.label} ${field}.${advisory.package}=${requirement}`,
            );
          } else {
            blockers.push(
              `${parent.label} requires ${advisory.package} ${requirement} (${node.key}@${node.version})`,
            );
          }
        }
      }
      // A copy nothing requires can still move within its major.
      if (parents.length === 0) {
        if (!nodePatches.some((version) => sameMajor(version, node.version))) {
          blockers.push(
            `${node.key}@${node.version}: no patched release in resolved major`,
          );
        }
        selectableForNode = selectableForNode.filter((version) =>
          sameMajor(version, node.version),
        );
      }
      nodeSelections.push({
        copyPath: node.key,
        label: `${node.key}@${node.version}`,
        versions: selectableForNode,
      });
    }
    const selection = combineSelections({
      overridden,
      copyPaths: vulnerable.map(({ key }) => key),
      sharedVersions,
      patchedVersions,
      nodeSelections,
    });
    if (
      patchedVersions.length > 0 &&
      pins.size === 0 &&
      blockers.length === 0
    ) {
      blockers.push(...selection.blockers);
    }
    const selectableVersions = selection.versions;
    const disposition = selectDisposition({
      advisory,
      acceptance,
      blockers,
      patchedVersions,
      selectableVersions,
      pins,
      quarantinedByVersion,
    });
    const action = dispositionAction(disposition);
    return {
      advisory,
      disposition,
      acceptance,
      affectedPaths: vulnerable.map(({ key }) => key),
      copies: packages
        .filter(({ name }) => name === advisory.package)
        .map(({ key: path, version }) => ({ path, version })),
      copyCandidates: selection.copyCandidates,
      resolutionPaths,
      action,
    };
  });
};

const dispositionAction = (disposition: AuditDisposition): string => {
  switch (disposition.status) {
    case "fix_available":
      return `Update the lockfile to a patched release: ${disposition.installableVersions.slice(-3).join(", ")}`;
    case "fix_in_quarantine": {
      const lowestFix =
        disposition.quarantinedVersions.at(0) ??
        panic("Missing quarantined patch");
      return `Temporarily add ${disposition.package} to minimumReleaseAgeExcludes with # quarantine-expires: ${lowestFix.installableSince}, then pin ${lowestFix.version}`;
    }
    case "pinned_resolution_blocked":
      return `Lift ${disposition.pins.join("; ")}; patched releases: ${disposition.patchedVersions.slice(-3).join(", ")}${disposition.blockers.length > 0 ? `; then upgrade the blocking parent: ${disposition.blockers.join("; ")}` : ""}`;
    case "upstream_blocked":
      return `Upgrade the blocking parent or review a dated acceptance: ${disposition.blockers.join("; ") || "no patched release published"}`;
    case "accepted":
      return `Review acceptance by ${disposition.acceptance.expiresOn ?? "a required expiry"}: ${disposition.acceptance.reason}`;
    default:
      disposition satisfies never;
      return panic("Unhandled dependency audit disposition");
  }
};

export const printAssessments = (
  assessments: readonly AdvisoryAssessment[],
): void => {
  console.info("Advisory\tPackage\tState\tOwner\tExpiry\tAction");
  for (const { advisory, disposition, acceptance, action } of assessments) {
    console.info(
      [
        advisory.id,
        advisory.package,
        disposition.status,
        acceptance?.owner ?? "supply-chain",
        acceptance?.expiresOn ?? "MISSING acceptance",
        action,
      ].join("\t"),
    );
  }
};

// The quarantine Bun applies while resolving: a release younger than the
// minimum age cannot be installed unless its package is excluded.
export type ReleaseAgePolicy = {
  minimumReleaseAgeSeconds: number;
  excludes: ReadonlySet<string>;
};
export const readReleaseAgePolicy = (bunfig: string): ReleaseAgePolicy => {
  const { excludes, minimumReleaseAge } = readInstallPolicy(bunfig);
  return { minimumReleaseAgeSeconds: minimumReleaseAge ?? 0, excludes };
};

type InstallableVersionsOptions = {
  name: string;
  versions: readonly string[];
  publishedAt: Readonly<Record<string, unknown>>;
  policy: ReleaseAgePolicy;
  now: Date;
};
export type InstallableRelease = {
  version: string;
  installableSince: string;
};

const installableSince = (
  name: string,
  published: string,
  policy: ReleaseAgePolicy,
): string =>
  new Date(
    Date.parse(published) +
      (policy.excludes.has(name) ? 0 : policy.minimumReleaseAgeSeconds * 1000),
  ).toISOString();

// A patch still in quarantine is not yet a fix: Bun would refuse to install it.
export const installableReleases = ({
  name,
  versions,
  publishedAt,
  policy,
  now,
}: InstallableVersionsOptions): InstallableRelease[] =>
  releaseAgeReleases({ name, versions, publishedAt, policy }).filter(
    ({ installableSince: since }) => Date.parse(since) <= now.getTime(),
  );

type ReleaseAgeReleasesOptions = Omit<InstallableVersionsOptions, "now">;
export const releaseAgeReleases = ({
  name,
  versions,
  publishedAt,
  policy,
}: ReleaseAgeReleasesOptions): InstallableRelease[] =>
  versions.flatMap((version) => {
    const published = publishedAt[version];
    if (typeof published !== "string") {
      return [];
    }
    const since = installableSince(name, published, policy);
    return [{ version, installableSince: since }];
  });

export const installableVersions = (
  options: InstallableVersionsOptions,
): string[] => installableReleases(options).map(({ version }) => version);

// Use Bun's registry configuration, as audit does, with no manifest cache so
// a newly published compatible patch changes the assessment immediately.
const readBunInfo = async (
  name: string,
  field?: "versions" | "time",
): Promise<unknown> => {
  const result = await Result.tryPromise(async () => {
    const proc = Bun.spawn(
      [
        "bash",
        nodePath.resolve(import.meta.dir, "retry.sh"),
        "bun",
        "--no-env-file",
        "info",
        name,
        ...(field === undefined ? [] : [field]),
        "--json",
        "--no-cache",
      ],
      {
        stdout: "pipe",
        stderr: "pipe",
        signal: AbortSignal.timeout(30_000),
      },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (exitCode !== 0) {
      return invalidAssessment(
        `Registry lookup failed for ${name}: ${stderr.trim()} (exit ${exitCode})`,
      );
    }
    const body: unknown = JSON.parse(stdout);
    return body;
  });
  if (result.isErr()) {
    return invalidAssessment(`Cannot assess ${name}: ${result.error.message}`);
  }
  return result.value;
};

// `spec` is `<name>` or `<name>@<version>`; the latter returns that version's
// manifest.
export const readRegistryDocument = async (spec: string): Promise<unknown> =>
  readBunInfo(spec);

// Published versions Bun would install now, honouring the quarantine.
export const readInstallableVersions = async (
  name: string,
  policy: ReleaseAgePolicy,
  now: Date,
): Promise<string[]> =>
  (await readInstallableReleases(name, policy, now)).map(
    ({ version }) => version,
  );

export const readInstallableReleases = async (
  name: string,
  policy: ReleaseAgePolicy,
  now: Date,
): Promise<InstallableRelease[]> => {
  const [versions, publishedAt] = await Promise.all([
    readBunInfo(name, "versions"),
    readBunInfo(name, "time"),
  ]);
  if (
    !Array.isArray(versions) ||
    !versions.every((version): version is string => typeof version === "string")
  ) {
    return invalidAssessment(`Registry lookup for ${name} has no version list`);
  }
  if (!record(publishedAt)) {
    return invalidAssessment(
      `Registry lookup for ${name} has no publish times`,
    );
  }
  return installableReleases({ name, versions, publishedAt, policy, now });
};

export const readReleaseAgeReleases = async (
  name: string,
  policy: ReleaseAgePolicy,
): Promise<InstallableRelease[]> => {
  const [versions, publishedAt] = await Promise.all([
    readBunInfo(name, "versions"),
    readBunInfo(name, "time"),
  ]);
  if (
    !Array.isArray(versions) ||
    !versions.every((version): version is string => typeof version === "string")
  ) {
    return invalidAssessment(`Registry lookup for ${name} has no version list`);
  }
  if (!record(publishedAt)) {
    return invalidAssessment(
      `Registry lookup for ${name} has no publish times`,
    );
  }
  return releaseAgeReleases({ name, versions, publishedAt, policy });
};
