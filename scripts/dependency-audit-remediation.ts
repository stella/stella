import { panic } from "better-result";

import type { BaselineEntry } from "./dependency-audit";
import type {
  AdvisoryAssessment,
  InstallableRelease,
} from "./dependency-audit-assessment";

export type DependencyAuditRemediationPlan = {
  pins: ReadonlyMap<string, string>;
  quarantineExclusions: readonly {
    package: string;
    version: string;
    quarantineExpires: string;
  }[];
  acceptanceDrafts: readonly BaselineEntry[];
};

type ResolvedRemediation = {
  assessments: readonly AdvisoryAssessment[];
  beforeLockfile: string;
  afterLockfile: string;
  revert: () => Promise<void>;
};

type VerifyRemediationOptions = PlanRemediationOptions & {
  resolve: (
    plan: DependencyAuditRemediationPlan,
  ) => Promise<ResolvedRemediation>;
};

const isPackageWideResolution = (name: string): boolean =>
  resolutionSegments(name).length === 1;

// Bun resolution paths use `/` both between packages and inside scoped names.
// Parse them before comparing so `example` never aliases `@vendor/example`.
const resolutionSegments = (resolution: string): string[] => {
  const segments: string[] = [];
  const parts = resolution.split("/");
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (part?.startsWith("@")) {
      const name = parts[index + 1];
      if (name !== undefined) {
        segments.push(`${part}/${name}`);
        index += 1;
      }
    } else if (part !== undefined && part !== "") {
      segments.push(part);
    }
  }
  return segments;
};

export const updatedResolutionEntries = (
  current: Readonly<Record<string, unknown>>,
  pins: ReadonlyMap<string, string>,
): Record<string, unknown> => {
  const packageWide = [...pins.keys()].filter(isPackageWideResolution);
  return Object.fromEntries([
    ...Object.entries(current).filter(([existing]) =>
      packageWide.every((name) => {
        const segments = resolutionSegments(existing);
        return segments.length === 1 || segments.at(-1) !== name;
      }),
    ),
    ...pins,
  ]);
};

type PlanRemediationOptions = {
  assessments: readonly AdvisoryAssessment[];
  now: Date;
};

const expiryDate = (now: Date): string => {
  const expiry = new Date(now);
  expiry.setUTCDate(expiry.getUTCDate() + 14);
  return expiry.toISOString().slice(0, 10);
};

const acceptanceDraft = (
  assessment: AdvisoryAssessment,
  now: Date,
): BaselineEntry => ({
  id: assessment.advisory.id,
  severity: assessment.advisory.severity,
  package: assessment.advisory.package,
  title: assessment.advisory.title,
  owner: "supply-chain",
  reason:
    "A patched release is not currently selectable; review the dependency path before this acceptance expires.",
  expiresOn: expiryDate(now),
  affectedPaths: assessment.affectedPaths,
});

const accepts = (version: string, requirement: string): boolean =>
  Bun.semver.satisfies(version, requirement);

const candidateVersions = (assessment: AdvisoryAssessment): string[] => {
  switch (assessment.disposition.status) {
    case "fix_available":
      return [
        ...assessment.disposition.installableVersions,
        ...assessment.disposition.quarantinedVersions.map(
          ({ version }) => version,
        ),
      ];
    case "fix_in_quarantine":
      return assessment.disposition.quarantinedVersions.map(
        ({ version }) => version,
      );
    case "pinned_resolution_blocked":
    case "upstream_blocked":
      return assessment.disposition.patchedVersions;
    case "accepted":
      return [];
    default:
      assessment.disposition satisfies never;
      return panic("Unhandled dependency audit remediation disposition");
  }
};

const quarantinedCandidates = (
  assessments: readonly AdvisoryAssessment[],
): Map<string, InstallableRelease> =>
  new Map(
    assessments.flatMap(({ disposition }) =>
      disposition.status === "fix_available" ||
      disposition.status === "fix_in_quarantine"
        ? disposition.quarantinedVersions.map(
            (release) => [release.version, release] as const,
          )
        : [],
    ),
  );

type ReleaseSelectionOptions = {
  group: readonly AdvisoryAssessment[];
  actionable: readonly AdvisoryAssessment[];
  quarantined: ReadonlyMap<string, InstallableRelease>;
  packageName: string;
};

type ReleaseSelection =
  | { status: "unselectable" }
  | { status: "unwritable" }
  | { status: "selected"; pins: Map<string, string>; versions: Set<string> };

const fixedAcceptedCount = (
  group: readonly AdvisoryAssessment[],
  version: string,
  copyPath: string,
): number =>
  group.filter(
    ({ advisory, affectedPaths, disposition }) =>
      disposition.status === "accepted" &&
      affectedPaths.includes(copyPath) &&
      !Bun.semver.satisfies(version, advisory.vulnerableVersions),
  ).length;

// A copy may take any release that fixes every actionable advisory, is a
// forward upgrade of that copy and satisfies the copy's own requirements, so
// copies on different release lines each stay on theirs.
const candidatesForCopy = ({
  actionable,
  copyPath,
  locked,
  requirements,
}: {
  actionable: readonly AdvisoryAssessment[];
  copyPath: string;
  locked: string | undefined;
  requirements: readonly string[];
}): string[] => {
  const affecting = actionable.filter(({ affectedPaths }) =>
    affectedPaths.includes(copyPath),
  );
  return [...new Set(affecting.flatMap(candidateVersions))]
    .filter((version) =>
      actionable.every(
        ({ advisory }) =>
          !Bun.semver.satisfies(version, advisory.vulnerableVersions),
      ),
    )
    .filter((version) =>
      affecting.every((assessment) =>
        candidateVersions(assessment).includes(version),
      ),
    )
    .filter(
      (version) =>
        locked === undefined || Bun.semver.order(version, locked) > 0,
    )
    .filter((version) =>
      requirements.length > 0
        ? requirements.every((requirement) => accepts(version, requirement))
        : locked === undefined ||
          version.split(".").at(0) === locked.split(".").at(0),
    );
};

// Copies that share a resolution key must share its release.
const connectedCopies = (
  copyPaths: readonly string[],
  keysOf: (copyPath: string) => readonly string[],
): string[][] => {
  const components: string[][] = [];
  const unassigned = new Set(copyPaths);
  for (const start of copyPaths) {
    if (!unassigned.delete(start)) {
      continue;
    }
    const component = [start];
    // The iterator also visits copies appended while it runs.
    for (const member of component) {
      const keys = new Set(keysOf(member));
      for (const other of [...unassigned]) {
        if (keysOf(other).some((key) => keys.has(key))) {
          unassigned.delete(other);
          component.push(other);
        }
      }
    }
    components.push(component);
  }
  return components;
};

const selectReleases = ({
  group,
  actionable,
  quarantined,
  packageName,
}: ReleaseSelectionOptions): ReleaseSelection => {
  const targetedCopies = [
    ...new Set(actionable.flatMap(({ affectedPaths }) => affectedPaths)),
  ];
  const copyVersions = new Map(
    group.flatMap(({ copies }) =>
      copies.map(({ path, version }) => [path, version] as const),
    ),
  );
  const resolutionPaths = group.flatMap(
    ({ resolutionPaths: assessmentPaths }) => assessmentPaths,
  );
  const pathsOf = (copyPath: string) =>
    resolutionPaths.filter(
      (resolutionPath) => resolutionPath.copyPath === copyPath,
    );
  const candidates = new Map(
    targetedCopies.map(
      (copyPath) =>
        [
          copyPath,
          candidatesForCopy({
            actionable,
            copyPath,
            locked: copyVersions.get(copyPath),
            requirements: pathsOf(copyPath).map(
              ({ requirement }) => requirement,
            ),
          }),
        ] as const,
    ),
  );
  if (
    targetedCopies.length === 0 ||
    targetedCopies.some((path) => (candidates.get(path)?.length ?? 0) === 0)
  ) {
    return { status: "unselectable" };
  }
  const commonTo = (copyPaths: readonly string[]): string[] =>
    [
      ...new Set(copyPaths.flatMap((path) => candidates.get(path) ?? [])),
    ].filter((version) =>
      copyPaths.every((path) => candidates.get(path)?.includes(version)),
    );
  // The lowest release wins, after the ones that also fix more accepted
  // advisories, and an installable release wins over a quarantined one.
  const pick = (
    copyPaths: readonly string[],
    versions: readonly string[],
  ): string | undefined => {
    const fixedAccepted = (version: string): number =>
      copyPaths.reduce(
        (total, copyPath) =>
          total + fixedAcceptedCount(group, version, copyPath),
        0,
      );
    const ordered = versions.toSorted(
      (left, right) =>
        fixedAccepted(right) - fixedAccepted(left) ||
        Bun.semver.order(left, right),
    );
    return (
      ordered.find((version) => !quarantined.has(version)) ?? ordered.at(0)
    );
  };

  const shared = pick(
    targetedCopies,
    commonTo(targetedCopies).filter((version) =>
      resolutionPaths.every(({ requirement }) => accepts(version, requirement)),
    ),
  );
  if (
    shared !== undefined &&
    [...copyVersions.keys()].every((path) => candidates.has(path)) &&
    resolutionPaths.every(
      ({ repositoryResolution }) => repositoryResolution !== true,
    )
  ) {
    return {
      status: "selected",
      pins: new Map([[packageName, shared]]),
      versions: new Set([shared]),
    };
  }

  const scopedPins = new Map<string, string>();
  for (const component of connectedCopies(targetedCopies, (copyPath) =>
    pathsOf(copyPath).map(({ resolution }) => resolution),
  )) {
    const version = pick(component, commonTo(component));
    if (
      version === undefined ||
      component.some((copyPath) => pathsOf(copyPath).length === 0)
    ) {
      return { status: "unwritable" };
    }
    for (const copyPath of component) {
      for (const { resolution } of pathsOf(copyPath)) {
        scopedPins.set(resolution, version);
      }
    }
  }
  return {
    status: "selected",
    pins: scopedPins,
    versions: new Set(scopedPins.values()),
  };
};

export const planDependencyAuditRemediation = ({
  assessments,
  now,
}: PlanRemediationOptions): DependencyAuditRemediationPlan => {
  const pins = new Map<string, string>();
  const quarantineExclusions: {
    package: string;
    version: string;
    quarantineExpires: string;
  }[] = [];
  const acceptanceDrafts: BaselineEntry[] = [];

  const groups = Map.groupBy(assessments, ({ advisory }) => advisory.package);
  for (const [packageName, group] of groups) {
    const actionable = group.filter(
      ({ disposition }) =>
        disposition.status === "fix_available" ||
        disposition.status === "fix_in_quarantine",
    );
    // An advisory with an existing acceptance is waived even when the
    // assessment reports it as blocked, so it never vetoes its siblings' fix.
    const blocked = group.some(
      ({ disposition, acceptance }) =>
        acceptance === undefined &&
        disposition.status !== "fix_available" &&
        disposition.status !== "fix_in_quarantine" &&
        disposition.status !== "accepted",
    );
    const quarantined = quarantinedCandidates(actionable);
    const selection =
      !blocked && actionable.length > 0
        ? selectReleases({ group, actionable, quarantined, packageName })
        : ({ status: "unselectable" } as const);

    if (selection.status === "unwritable") {
      for (const assessment of group) {
        if (assessment.acceptance === undefined) {
          acceptanceDrafts.push(acceptanceDraft(assessment, now));
        }
      }
      continue;
    }
    if (selection.status === "selected") {
      for (const [resolution, version] of selection.pins) {
        pins.set(resolution, version);
      }
      for (const version of selection.versions) {
        const quarantinedRelease = quarantined.get(version);
        if (quarantinedRelease !== undefined) {
          quarantineExclusions.push({
            package: packageName,
            version,
            quarantineExpires: quarantinedRelease.installableSince,
          });
        }
      }
      continue;
    }

    for (const assessment of group) {
      if (
        assessment.acceptance === undefined &&
        assessment.disposition.status !== "accepted" &&
        assessment.disposition.status !== "pinned_resolution_blocked"
      ) {
        acceptanceDrafts.push(acceptanceDraft(assessment, now));
      }
    }
  }

  return { pins, quarantineExclusions, acceptanceDrafts };
};

const advisoryKey = ({ advisory }: AdvisoryAssessment): string =>
  `${advisory.id}/${advisory.package}`;

type LockedCopy = {
  name: string;
  version: string;
  details: Record<string, unknown>;
};

const lockfileCopies = (lockfile: string): Map<string, LockedCopy> => {
  const parsed: unknown = Bun.JSONC.parse(lockfile);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return new Map();
  }
  const packages = Reflect.get(parsed, "packages");
  if (
    typeof packages !== "object" ||
    packages === null ||
    Array.isArray(packages)
  ) {
    return new Map();
  }
  return new Map(
    Object.entries(packages).flatMap(([path, entry]) => {
      if (!Array.isArray(entry) || typeof entry.at(0) !== "string") {
        return [];
      }
      const resolution = entry.at(0);
      const separator = resolution.indexOf(
        "@",
        resolution.startsWith("@") ? 1 : 0,
      );
      const details = entry.at(2);
      return [
        [
          path,
          {
            name: resolution.slice(0, separator),
            version: resolution.slice(separator + 1),
            details:
              typeof details === "object" &&
              details !== null &&
              !Array.isArray(details)
                ? details
                : {},
          },
        ] as const,
      ];
    }),
  );
};

type SafeCopyChangesOptions = {
  beforeLockfile: string;
  afterLockfile: string;
  targetedCopies: ReadonlySet<string>;
  requirements: ReadonlyMap<string, readonly string[]>;
  plannedResolutions: ReadonlyMap<string, string>;
};

const changedCopiesAreSafe = ({
  beforeLockfile,
  afterLockfile,
  targetedCopies,
  requirements,
  plannedResolutions,
}: SafeCopyChangesOptions): boolean => {
  const before = lockfileCopies(beforeLockfile);
  const after = lockfileCopies(afterLockfile);
  const paths = new Set([...before.keys(), ...after.keys()]);
  for (const path of paths) {
    const oldCopy = before.get(path);
    const newCopy = after.get(path);
    if (oldCopy?.version === newCopy?.version) {
      continue;
    }
    if (
      oldCopy === undefined ||
      newCopy === undefined ||
      oldCopy.name !== newCopy.name ||
      !targetedCopies.has(path)
    ) {
      return false;
    }
    if (
      requirements
        .get(path)
        ?.some((requirement) => !accepts(newCopy.version, requirement)) === true
    ) {
      return false;
    }
    const plannedResolution = plannedResolutions.get(path);
    if (plannedResolution !== undefined) {
      if (newCopy.version !== plannedResolution) {
        return false;
      }
      continue;
    }
    for (const field of [
      "dependencies",
      "optionalDependencies",
      "peerDependencies",
    ] as const) {
      for (const [parentPath, parent] of before) {
        const dependencies = parent.details[field];
        if (
          typeof dependencies !== "object" ||
          dependencies === null ||
          Array.isArray(dependencies)
        ) {
          continue;
        }
        const requirement = Reflect.get(dependencies, oldCopy.name);
        if (typeof requirement !== "string") {
          continue;
        }
        const parentSegments = resolutionSegments(parentPath);
        const candidates = parentSegments.map(
          (_, index) =>
            `${parentSegments.slice(0, parentSegments.length - index).join("/")}/${oldCopy.name}`,
        );
        if (
          candidates.includes(path) &&
          !accepts(newCopy.version, requirement)
        ) {
          return false;
        }
      }
    }
  }
  return true;
};

/**
 * Lets Bun decide whether each package-level proposal is valid. The resolver
 * owns the filesystem transaction and supplies a rollback for a rejected
 * proposal; process and registry failures reject instead of becoming drafts.
 */
export const verifyDependencyAuditRemediation = async ({
  assessments,
  now,
  resolve,
}: VerifyRemediationOptions): Promise<DependencyAuditRemediationPlan> => {
  const pins = new Map<string, string>();
  const quarantineExclusions: DependencyAuditRemediationPlan["quarantineExclusions"][number][] =
    [];
  const acceptanceDrafts: BaselineEntry[] = [];
  const initial = new Set(assessments.map(advisoryKey));
  const appliedReverts: (() => Promise<void>)[] = [];

  try {
    for (const group of Map.groupBy(
      assessments,
      ({ advisory }) => advisory.package,
    ).values()) {
      const proposal = planDependencyAuditRemediation({
        assessments: group,
        now,
      });
      if (proposal.pins.size === 0) {
        acceptanceDrafts.push(...proposal.acceptanceDrafts);
        continue;
      }

      const resolved = await resolve(proposal);
      const remaining = new Set(resolved.assessments.map(advisoryKey));
      const targets = new Set(
        group
          .filter(
            ({ disposition }) =>
              disposition.status === "fix_available" ||
              disposition.status === "fix_in_quarantine",
          )
          .map(advisoryKey),
      );
      const targetRemains = [...targets].some((key) => remaining.has(key));
      const introducedAdvisory = [...remaining].some(
        (key) => !initial.has(key),
      );
      const lockfileChangesAreSafe = changedCopiesAreSafe({
        beforeLockfile: resolved.beforeLockfile,
        afterLockfile: resolved.afterLockfile,
        targetedCopies: new Set(
          group.flatMap(({ affectedPaths }) => affectedPaths),
        ),
        requirements: new Map(
          group.flatMap(({ resolutionPaths }) =>
            resolutionPaths.map(
              ({ copyPath }) =>
                [
                  copyPath,
                  resolutionPaths
                    .filter((path) => path.copyPath === copyPath)
                    .map(({ requirement }) => requirement),
                ] as const,
            ),
          ),
        ),
        plannedResolutions: new Map(
          group.flatMap(({ resolutionPaths }) =>
            resolutionPaths.flatMap(
              ({ copyPath, repositoryResolution, resolution }) => {
                if (repositoryResolution !== true) {
                  return [];
                }
                const planned = proposal.pins.get(resolution);
                return planned === undefined
                  ? []
                  : ([[copyPath, planned]] as const);
              },
            ),
          ),
        ),
      });
      if (targetRemains || introducedAdvisory || !lockfileChangesAreSafe) {
        await resolved.revert();
        acceptanceDrafts.push(
          ...group.flatMap((assessment) =>
            assessment.acceptance === undefined
              ? [acceptanceDraft(assessment, now)]
              : [],
          ),
        );
        continue;
      }

      appliedReverts.push(resolved.revert);
      for (const [name, version] of proposal.pins) {
        pins.set(name, version);
      }
      quarantineExclusions.push(...proposal.quarantineExclusions);
    }
  } catch (error) {
    // Each revert restores a cumulative snapshot, so they must finish one at a
    // time, newest first.
    for (const revert of appliedReverts.toReversed()) {
      await revert();
    }
    throw error;
  }

  return { pins, quarantineExclusions, acceptanceDrafts };
};
