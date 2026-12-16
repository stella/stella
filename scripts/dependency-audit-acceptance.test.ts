import { describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { rejectionOf } from "@stll/property-testing/rejection";
import { createTestState } from "@stll/test-state";

import { readLockedPackages } from "./check-standalone-lockfiles";
import {
  addQuarantineExclusion,
  type Advisory,
  AuditCommandError,
  type Baseline,
  BaselineError,
  check,
  checkRelease,
  collectGatedAdvisories,
  pruneBaseline,
  quarantinedRemediationBody,
  readBaseline,
  remediationOutputs,
  runDependencyAuditCli,
  runReleaseCheck as executeReleaseAudit,
  withQuarantineExclusions,
  writeBaseline,
} from "./dependency-audit";
import {
  expiringAcceptances,
  lapsedAcceptances,
  patchedAcceptanceWindows,
} from "./dependency-audit-acceptance";
import {
  type AdvisoryAssessment,
  assessAdvisories,
} from "./dependency-audit-assessment";
import {
  planDependencyAuditRemediation,
  updatedResolutionEntries,
  verifyDependencyAuditRemediation,
} from "./dependency-audit-remediation";

const testState = createTestState({ file: import.meta.path, config: {} });
const advisory = { id: "GHSA-aaaa-bbbb-cccc", vulnerableVersions: "<=1.4.0" };
const releases = (version: string | undefined) => () =>
  version === undefined
    ? undefined
    : [{ version, installableSince: "2026-10-01T00:00:00.000Z" }];
const currentAdvisory: Advisory = {
  ...advisory,
  severity: "high",
  package: "pkg",
  title: "test advisory",
};
// The patches an assessment of a single copy finds selectable for it.
const patchesOf = (
  disposition: AdvisoryAssessment["disposition"],
): string[] => {
  switch (disposition.status) {
    case "fix_available":
      return [
        ...disposition.installableVersions,
        ...disposition.quarantinedVersions.map(({ version }) => version),
      ];
    case "fix_in_quarantine":
      return disposition.quarantinedVersions.map(({ version }) => version);
    case "pinned_resolution_blocked":
    case "upstream_blocked":
      return disposition.patchedVersions;
    case "accepted":
      return [];
    default:
      disposition satisfies never;
      throw new TypeError("Unhandled disposition");
  }
};

test("remediation plans pins, quarantine exclusions, and dated blocker acceptances", () => {
  const assessment = (
    packageName: string,
    disposition: AdvisoryAssessment["disposition"],
  ): AdvisoryAssessment => ({
    advisory: { ...currentAdvisory, package: packageName },
    disposition,
    acceptance: undefined,
    affectedPaths: [packageName],
    copies: [{ path: packageName, version: "1.4.0" }],
    copyCandidates: [
      { copyPath: packageName, versions: patchesOf(disposition) },
    ],
    resolutionPaths: [],
    action: "test action",
  });
  const plan = planDependencyAuditRemediation({
    now: new Date("2026-10-31T12:00:00.000Z"),
    assessments: [
      assessment("available", {
        status: "fix_available",
        installableVersions: ["1.4.1"],
        quarantinedVersions: [],
      }),
      assessment("quarantined", {
        status: "fix_in_quarantine",
        package: "quarantined",
        installableVersions: [],
        quarantinedVersions: [
          {
            version: "1.4.1",
            installableSince: "2026-11-01T04:44:07.718Z",
          },
        ],
      }),
      assessment("blocked", {
        status: "upstream_blocked",
        blockers: ["no forward patched release"],
        patchedVersions: [],
      }),
    ],
  });
  expect([...plan.pins]).toEqual([
    ["available", "1.4.1"],
    ["quarantined", "1.4.1"],
  ]);
  expect(plan.quarantineExclusions).toEqual([
    {
      package: "quarantined",
      version: "1.4.1",
      quarantineExpires: "2026-11-01T04:44:07.718Z",
    },
  ]);
  expect(plan.acceptanceDrafts).toEqual([
    expect.objectContaining({
      package: "blocked",
      owner: "supply-chain",
      expiresOn: "2026-11-14",
      affectedPaths: ["blocked"],
    }),
  ]);
});

test("quarantined remediation reports publisher provenance and maintainer continuity", async () => {
  const plan = {
    pins: new Map([["pkg", "2.0.0"]]),
    quarantineExclusions: [
      {
        package: "pkg",
        version: "2.0.0",
        quarantineExpires: "2026-11-03T00:00:00.000Z",
      },
    ],
    acceptanceDrafts: [],
  };
  // The shape `bun info <name>@<version> --json` returns: one version's
  // manifest with the package-wide time map.
  const time = {
    created: "2026-08-01T00:00:00.000Z",
    modified: "2026-10-30T00:00:00.000Z",
    "1.0.0": "2026-09-01T00:00:00.000Z",
    "2.0.0": "2026-10-30T00:00:00.000Z",
  };
  const manifests: Record<string, unknown> = {
    "pkg@1.0.0": { version: "1.0.0", maintainers: [{ name: "alice" }], time },
    "pkg@2.0.0": {
      version: "2.0.0",
      _npmUser: { name: "alice" },
      versions: ["1.0.0", "2.0.0"],
      time,
    },
  };
  const readDocument = async (spec: string) => manifests[spec];
  const body = await quarantinedRemediationBody(plan, readDocument);
  expect(await remediationOutputs(plan, readDocument)).toEqual({
    quarantined: "true",
    prBody: body,
  });
  expect(body).toContain("| Package | Pinned version | npm publish time |");
  expect(body).toContain(
    "| pkg | 2.0.0 | 2026-10-30T00:00:00.000Z | alice | yes |",
  );
});

test("non-quarantined remediation keeps the summary without registry reads", async () => {
  let reads = 0;
  const body = await quarantinedRemediationBody(
    { pins: new Map(), quarantineExclusions: [], acceptanceDrafts: [] },
    async () => {
      reads += 1;
      return {};
    },
  );
  expect(reads).toBe(0);
  expect(body).not.toContain("| Package |");
  expect(
    await remediationOutputs({
      pins: new Map(),
      quarantineExclusions: [],
      acceptanceDrafts: [],
    }),
  ).toEqual({ quarantined: "false" });
});

describe("remediation selects one complete package fix", () => {
  const assessment = ({
    id,
    vulnerableVersions,
    disposition,
  }: {
    id: string;
    vulnerableVersions: string;
    disposition: AdvisoryAssessment["disposition"];
  }): AdvisoryAssessment => ({
    advisory: { ...currentAdvisory, id, vulnerableVersions },
    disposition,
    acceptance: undefined,
    affectedPaths: ["pkg"],
    copies: [{ path: "pkg", version: "1.4.0" }],
    copyCandidates: [{ copyPath: "pkg", versions: patchesOf(disposition) }],
    resolutionPaths: [],
    action: "test action",
  });
  const available = (
    id: string,
    vulnerableVersions: string,
    installableVersions: string[],
    quarantinedVersions: {
      version: string;
      installableSince: string;
    }[] = [],
  ) =>
    assessment({
      id,
      vulnerableVersions,
      disposition: {
        status: "fix_available",
        installableVersions,
        quarantinedVersions,
      },
    });
  const accepted = (
    id: string,
    vulnerableVersions: string,
  ): AdvisoryAssessment => {
    const acceptance = {
      id,
      severity: currentAdvisory.severity,
      package: currentAdvisory.package,
      title: currentAdvisory.title,
      owner: "supply-chain",
      reason: "test acceptance",
      expiresOn: "2026-11-14",
      affectedPaths: ["pkg"],
    };
    return {
      ...assessment({
        id,
        vulnerableVersions,
        disposition: { status: "accepted", acceptance },
      }),
      acceptance,
    };
  };
  const now = new Date("2026-10-31T12:00:00.000Z");

  test("an accepted advisory does not block a release that fixes it and a new advisory", () => {
    const plan = planDependencyAuditRemediation({
      now,
      assessments: [
        accepted("GHSA-1111-1111-1111", "<1.5.1"),
        available("GHSA-2222-2222-2222", "<1.5.0", ["1.5.0", "1.5.1"]),
      ],
    });

    expect([...plan.pins]).toEqual([["pkg", "1.5.1"]]);
    expect(plan.acceptanceDrafts).toEqual([]);
  });

  test("an accepted advisory may remain when the selected release fixes only the new advisory", () => {
    const plan = planDependencyAuditRemediation({
      now,
      assessments: [
        accepted("GHSA-1111-1111-1111", ">=1.5.0"),
        available("GHSA-2222-2222-2222", "<1.5.0", ["1.5.0"]),
      ],
    });

    expect([...plan.pins]).toEqual([["pkg", "1.5.0"]]);
    expect(plan.acceptanceDrafts).toEqual([]);
  });

  test("two advisories select the lowest common fix in either input order", () => {
    const assessments = [
      available("GHSA-1111-1111-1111", "<1.5.1", ["1.5.1"]),
      available("GHSA-2222-2222-2222", "<=1.4.0", ["1.4.1", "1.5.1"]),
    ];
    for (const input of [assessments, assessments.toReversed()]) {
      const plan = planDependencyAuditRemediation({ assessments: input, now });
      expect([...plan.pins]).toEqual([["pkg", "1.5.1"]]);
      expect(plan.quarantineExclusions).toEqual([]);
    }
  });

  test("an installable common fix wins over an earlier quarantined fix", () => {
    const plan = planDependencyAuditRemediation({
      now,
      assessments: [
        available(
          "GHSA-1111-1111-1111",
          "<=1.4.0",
          ["1.4.2"],
          [
            {
              version: "1.4.1",
              installableSince: "2026-11-01T04:44:07.718Z",
            },
          ],
        ),
      ],
    });
    expect([...plan.pins]).toEqual([["pkg", "1.4.2"]]);
    expect(plan.quarantineExclusions).toEqual([]);
  });

  test("a quarantined fix is pinned with its temporary exclusion", () => {
    const plan = planDependencyAuditRemediation({
      now,
      assessments: [
        assessment({
          id: "GHSA-1111-1111-1111",
          vulnerableVersions: "<=1.4.0",
          disposition: {
            status: "fix_in_quarantine",
            package: "pkg",
            installableVersions: [],
            quarantinedVersions: [
              {
                version: "1.4.1",
                installableSince: "2026-11-01T04:44:07.718Z",
              },
            ],
          },
        }),
      ],
    });
    expect([...plan.pins]).toEqual([["pkg", "1.4.1"]]);
    expect(plan.quarantineExclusions).toEqual([
      {
        package: "pkg",
        version: "1.4.1",
        quarantineExpires: "2026-11-01T04:44:07.718Z",
      },
    ]);
  });

  test("no common fix drafts every remaining advisory without a partial pin", () => {
    const plan = planDependencyAuditRemediation({
      now,
      assessments: [
        available("GHSA-1111-1111-1111", ">=1.5.0", ["1.4.1"]),
        available("GHSA-2222-2222-2222", "<2.0.0", ["2.0.0"]),
      ],
    });
    expect([...plan.pins]).toEqual([]);
    expect(plan.quarantineExclusions).toEqual([]);
    expect(plan.acceptanceDrafts.map(({ id }) => id)).toEqual([
      "GHSA-1111-1111-1111",
      "GHSA-2222-2222-2222",
    ]);
  });
});

describe("remediation verifies the resolver result", () => {
  const now = new Date("2026-10-31T12:00:00.000Z");
  const assessment: AdvisoryAssessment = {
    advisory: currentAdvisory,
    disposition: {
      status: "fix_available",
      installableVersions: ["1.4.1"],
      quarantinedVersions: [],
    },
    acceptance: undefined,
    affectedPaths: ["parent/example"],
    copies: [
      { path: "parent/example", version: "1.4.0" },
      { path: "other/example", version: "2.0.0" },
    ],
    copyCandidates: [{ copyPath: "parent/example", versions: ["1.4.1"] }],
    resolutionPaths: [
      {
        copyPath: "parent/example",
        resolution: "parent/example",
        requirement: "^1.0.0",
      },
      {
        copyPath: "other/example",
        resolution: "other/example",
        requirement: "^2.0.0",
      },
    ],
    action: "test action",
  };

  test("a quarantined mailauth/joi resolution survives end-to-end verification", async () => {
    const beforeLockfile = JSON.stringify({
      packages: {
        mailauth: ["mailauth@7.1.1", "", { dependencies: { joi: "18.2.9" } }],
        "mailauth/joi": ["joi@18.2.9", "", {}],
      },
    });
    const assessments = assessAdvisories({
      advisories: [
        {
          id: "GHSA-4528-x5fx-h6hg",
          severity: "high",
          package: "joi",
          title: "test advisory",
          vulnerableVersions: "<18.3.1",
        },
      ],
      accepted: [],
      lockfile: beforeLockfile,
      manifest: { resolutions: { "mailauth/joi": "18.2.9" } },
      versions: new Map([["joi", ["18.2.9"]]]),
      quarantinedReleases: new Map([
        [
          "joi",
          [
            {
              version: "18.3.1",
              installableSince: "2026-11-01T04:44:07.718Z",
            },
          ],
        ],
      ]),
    });
    let reverted = false;

    const plan = await verifyDependencyAuditRemediation({
      assessments,
      now,
      resolve: async () => ({
        assessments: [],
        beforeLockfile,
        afterLockfile: beforeLockfile.replace("joi@18.2.9", "joi@18.3.1"),
        revert: async () => {
          reverted = true;
        },
      }),
    });

    expect(reverted).toBe(false);
    expect([...plan.pins]).toEqual([["mailauth/joi", "18.3.1"]]);
    expect(plan.quarantineExclusions).toEqual([
      {
        package: "joi",
        version: "18.3.1",
        quarantineExpires: "2026-11-01T04:44:07.718Z",
      },
    ]);
    expect(plan.acceptanceDrafts).toEqual([]);
  });

  test("a copy without a repository resolution cannot leave its parent range", async () => {
    const exactParentAssessment = {
      ...assessment,
      resolutionPaths: [
        {
          copyPath: "parent/example",
          resolution: "parent/example",
          requirement: "*",
        },
      ],
    } satisfies AdvisoryAssessment;
    const beforeLockfile = JSON.stringify({
      packages: {
        parent: ["parent@1.0.0", "", { dependencies: { example: "1.4.0" } }],
        "parent/example": ["example@1.4.0", "", {}],
      },
    });
    let reverted = false;

    const plan = await verifyDependencyAuditRemediation({
      assessments: [exactParentAssessment],
      now,
      resolve: async () => ({
        assessments: [],
        beforeLockfile,
        afterLockfile: beforeLockfile.replace("example@1.4.0", "example@1.4.1"),
        revert: async () => {
          reverted = true;
        },
      }),
    });

    expect(reverted).toBe(true);
    expect([...plan.pins]).toEqual([]);
    expect(plan.acceptanceDrafts).toHaveLength(1);
  });

  test("two parent versions fall back to a draft when Bun keeps the vulnerable copy", async () => {
    let reverted = false;
    const plan = await verifyDependencyAuditRemediation({
      assessments: [assessment],
      now,
      resolve: async () => ({
        assessments: [assessment],
        beforeLockfile: JSON.stringify({ packages: {} }),
        afterLockfile: JSON.stringify({ packages: {} }),
        revert: async () => {
          reverted = true;
        },
      }),
    });

    expect(reverted).toBe(true);
    expect([...plan.pins]).toEqual([]);
    expect(plan.acceptanceDrafts.map(({ id }) => id)).toEqual([
      currentAdvisory.id,
    ]);
  });

  test("rejects a proposal that also moves a safe copy out of its range", async () => {
    let reverted = false;
    const beforeLockfile = JSON.stringify({
      packages: {
        parent: ["parent@1.0.0", "", { dependencies: { example: "^1.0.0" } }],
        "parent/example": ["example@1.4.0", "", {}],
        other: ["other@2.0.0", "", { dependencies: { example: "^2.0.0" } }],
        "other/example": ["example@2.0.0", "", {}],
      },
    });
    const afterLockfile = beforeLockfile
      .replace("example@1.4.0", "example@1.4.1")
      .replace("example@2.0.0", "example@1.4.1");
    const plan = await verifyDependencyAuditRemediation({
      assessments: [assessment],
      now,
      resolve: async () => ({
        assessments: [],
        beforeLockfile,
        afterLockfile,
        revert: async () => {
          reverted = true;
        },
      }),
    });

    expect(reverted).toBe(true);
    expect([...plan.pins]).toEqual([]);
    expect(plan.acceptanceDrafts).toHaveLength(1);
  });

  test("rejects a changed safe copy even when it remains in its declared range", async () => {
    let reverted = false;
    const beforeLockfile = JSON.stringify({
      packages: {
        "parent/example": ["example@1.4.0", "", {}],
        "other/example": ["example@2.0.0", "", {}],
      },
    });
    const plan = await verifyDependencyAuditRemediation({
      assessments: [assessment],
      now,
      resolve: async () => ({
        assessments: [],
        beforeLockfile,
        afterLockfile: beforeLockfile
          .replace("example@1.4.0", "example@1.4.1")
          .replace("example@2.0.0", "example@2.0.1"),
        revert: async () => {
          reverted = true;
        },
      }),
    });

    expect(reverted).toBe(true);
    expect([...plan.pins]).toEqual([]);
  });

  test("a verified package-wide fix replaces a vulnerable scoped pin", async () => {
    let resolutions: Record<string, unknown> = {
      "parent/pkg": "1.4.0",
      unrelated: "3.0.0",
    };
    const packageAssessment = {
      ...assessment,
      advisory: { ...currentAdvisory, package: "pkg" },
      affectedPaths: ["pkg"],
      copies: [{ path: "pkg", version: "1.4.0" }],
      copyCandidates: [{ copyPath: "pkg", versions: ["1.4.1"] }],
      resolutionPaths: [],
    } satisfies AdvisoryAssessment;
    const plan = await verifyDependencyAuditRemediation({
      assessments: [packageAssessment],
      now,
      resolve: async (proposal) => {
        resolutions = updatedResolutionEntries(resolutions, proposal.pins);
        const patchedVersionSelected =
          resolutions["pkg"] === "1.4.1" &&
          resolutions["parent/pkg"] === undefined;
        return {
          assessments: patchedVersionSelected ? [] : [packageAssessment],
          beforeLockfile: JSON.stringify({
            packages: { pkg: ["pkg@1.4.0", "", {}] },
          }),
          afterLockfile: JSON.stringify({
            packages: { pkg: ["pkg@1.4.1", "", {}] },
          }),
          revert: async () => {},
        };
      },
    });

    expect([...plan.pins]).toEqual([["pkg", "1.4.1"]]);
    expect(resolutions).toEqual({ pkg: "1.4.1", unrelated: "3.0.0" });
  });

  test("a resolver error is propagated instead of becoming a draft", async () => {
    expect(
      await rejectionOf(
        verifyDependencyAuditRemediation({
          assessments: [assessment],
          now,
          resolve: async () => {
            throw new TypeError("registry unavailable");
          },
        }),
      ),
    ).toMatchObject({ message: "registry unavailable" });
  });

  test("a later resolver error reverts every previously applied package", async () => {
    const first = {
      ...assessment,
      affectedPaths: ["pkg"],
      copies: [{ path: "pkg", version: "1.4.0" }],
      copyCandidates: [{ copyPath: "pkg", versions: ["1.4.1"] }],
      resolutionPaths: [],
    } satisfies AdvisoryAssessment;
    const second = {
      ...first,
      advisory: { ...first.advisory, package: "second" },
      affectedPaths: ["second"],
      copies: [{ path: "second", version: "1.4.0" }],
      copyCandidates: [{ copyPath: "second", versions: ["1.4.1"] }],
      resolutionPaths: [],
    } satisfies AdvisoryAssessment;
    let firstReverted = false;
    let calls = 0;

    expect(
      await rejectionOf(
        verifyDependencyAuditRemediation({
          assessments: [first, second],
          now,
          resolve: async () => {
            calls += 1;
            if (calls === 2) {
              throw new TypeError("second resolver failed");
            }
            return {
              assessments: [],
              beforeLockfile: JSON.stringify({ packages: {} }),
              afterLockfile: JSON.stringify({ packages: {} }),
              revert: async () => {
                firstReverted = true;
              },
            };
          },
        }),
      ),
    ).toMatchObject({ message: "second resolver failed" });
    expect(firstReverted).toBe(true);
  });

  test("reverts run one at a time, newest first", async () => {
    const packageAssessment = (name: string) =>
      ({
        ...assessment,
        advisory: { ...assessment.advisory, package: name },
        affectedPaths: [name],
        copies: [{ path: name, version: "1.4.0" }],
        copyCandidates: [{ copyPath: name, versions: ["1.4.1"] }],
        resolutionPaths: [],
      }) satisfies AdvisoryAssessment;
    const events: string[] = [];
    let calls = 0;

    await rejectionOf(
      verifyDependencyAuditRemediation({
        assessments: ["first", "second", "third"].map(packageAssessment),
        now,
        resolve: async () => {
          calls += 1;
          if (calls === 3) {
            throw new TypeError("third resolver failed");
          }
          const applied = calls;
          return {
            assessments: [],
            beforeLockfile: JSON.stringify({ packages: {} }),
            afterLockfile: JSON.stringify({ packages: {} }),
            // Each revert restores a cumulative snapshot; overlapping reverts
            // would interleave their start and end events.
            revert: async () => {
              events.push(`start ${String(applied)}`);
              await Promise.resolve();
              await Promise.resolve();
              events.push(`end ${String(applied)}`);
            },
          };
        },
      }),
    );
    expect(events).toEqual(["start 2", "end 2", "start 1", "end 1"]);
  });
});

test("a shared copy retains every parent-qualified resolution", () => {
  const shared = {
    advisory: currentAdvisory,
    disposition: {
      status: "fix_available",
      installableVersions: ["1.4.1"],
      quarantinedVersions: [],
    },
    acceptance: undefined,
    affectedPaths: ["example"],
    copies: [{ path: "example", version: "1.4.0" }],
    copyCandidates: [{ copyPath: "example", versions: ["1.4.1"] }],
    resolutionPaths: [
      {
        copyPath: "example",
        resolution: "one/example",
        requirement: "^1.4.0",
        repositoryResolution: true,
      },
      {
        copyPath: "example",
        resolution: "two/example",
        requirement: "^1.4.0",
        repositoryResolution: true,
      },
    ],
    action: "test action",
  } satisfies AdvisoryAssessment;

  const plan = planDependencyAuditRemediation({
    assessments: [shared],
    now: new Date(),
  });
  expect([...plan.pins]).toEqual([
    ["one/example", "1.4.1"],
    ["two/example", "1.4.1"],
  ]);
});

test("adding the first quarantine exclusion keeps the array end outside its comment", () => {
  expect(
    addQuarantineExclusion(
      "minimumReleaseAgeExcludes = [] # temporary exceptions\n",
      '  "example", # quarantine-expires: 2026-11-01T00:00:00.000Z',
    ),
  ).toBe(`minimumReleaseAgeExcludes = [
  "example", # quarantine-expires: 2026-11-01T00:00:00.000Z
] # temporary exceptions
`);
});

test("a quarantine exclusion goes onto its own line of a multi-line array", () => {
  expect(
    addQuarantineExclusion(
      'minimumReleaseAgeExcludes = [\n  "existing",\n]\n',
      '  "example", # quarantine-expires: 2026-11-01T00:00:00.000Z',
    ),
  ).toBe(`minimumReleaseAgeExcludes = [
  "example", # quarantine-expires: 2026-11-01T00:00:00.000Z
  "existing",
]
`);
});

test("a standalone bunfig gains only the exclusions its lockfile resolves", () => {
  const exclusions = [
    { package: "cross-spawn", quarantineExpires: "2026-12-03T00:00:00.000Z" },
    { package: "unrelated", quarantineExpires: "2026-12-03T00:00:00.000Z" },
  ];
  const bunfig = "minimumReleaseAgeExcludes = [\n]\n";
  expect(
    withQuarantineExclusions({
      bunfig,
      exclusions,
      lockedPackages: readLockedPackages(
        '"cross-spawn": ["cross-spawn@7.0.6", "", {}, "sha512-x"],',
      ),
    }),
  ).toBe(`minimumReleaseAgeExcludes = [
  "cross-spawn", # quarantine-expires: 2026-12-03T00:00:00.000Z
]
`);
  // The root takes every exclusion, and an existing entry is not repeated.
  const root = withQuarantineExclusions({ bunfig, exclusions });
  expect(root).toContain('"cross-spawn"');
  expect(root).toContain('"unrelated"');
  expect(withQuarantineExclusions({ bunfig: root, exclusions })).toBe(root);
});

test("a package excluded for several release lines lasts until its last release leaves quarantine", () => {
  const bunfig = "minimumReleaseAgeExcludes = [\n]\n";
  const lines = [
    { package: "ws", quarantineExpires: "2026-12-03T00:00:00.000Z" },
    { package: "ws", quarantineExpires: "2026-12-05T00:00:00.000Z" },
    { package: "ws", quarantineExpires: "2026-12-04T00:00:00.000Z" },
  ];
  const expected = `minimumReleaseAgeExcludes = [
  "ws", # quarantine-expires: 2026-12-05T00:00:00.000Z
]
`;
  expect(withQuarantineExclusions({ bunfig, exclusions: lines })).toBe(
    expected,
  );
  expect(
    withQuarantineExclusions({ bunfig, exclusions: lines.toReversed() }),
  ).toBe(expected);
});

test("a later proposal extends an existing temporary exclusion, never a permanent one", () => {
  const bunfig = `minimumReleaseAgeExcludes = [
  "permanent",
  "ws", # quarantine-expires: 2026-12-03T00:00:00.000Z
  "later", # quarantine-expires: 2026-12-09T00:00:00.000Z
]
`;
  expect(
    withQuarantineExclusions({
      bunfig,
      exclusions: [
        { package: "permanent", quarantineExpires: "2026-12-05T00:00:00.000Z" },
        { package: "ws", quarantineExpires: "2026-12-05T00:00:00.000Z" },
        { package: "later", quarantineExpires: "2026-12-05T00:00:00.000Z" },
      ],
    }),
  ).toBe(`minimumReleaseAgeExcludes = [
  "permanent",
  "ws", # quarantine-expires: 2026-12-05T00:00:00.000Z
  "later", # quarantine-expires: 2026-12-09T00:00:00.000Z
]
`);
});

test("a non-empty inline exclusion array is refused instead of rewritten", () => {
  expect(() =>
    addQuarantineExclusion(
      'minimumReleaseAgeExcludes = ["existing"]\n',
      '  "example", # quarantine-expires: 2026-11-01T00:00:00.000Z',
    ),
  ).toThrow("must be an empty or multi-line array");
});

test("package-wide pins preserve differently named scoped packages", () => {
  expect(
    updatedResolutionEntries(
      {
        "@vendor/example": "2.0.0",
        "parent/@vendor/example": "2.0.0",
        "parent/example": "1.0.0",
      },
      new Map([["example", "1.4.1"]]),
    ),
  ).toEqual({
    "@vendor/example": "2.0.0",
    "parent/@vendor/example": "2.0.0",
    example: "1.4.1",
  });
});

test("newer patched releases preserve the first installable patch deadline", () => {
  const patchReleases = [
    { version: "1.4.1", installableSince: "2026-10-01T00:00:00.000Z" },
    { version: "1.4.2", installableSince: "2026-10-03T00:00:00.000Z" },
  ];
  const options = {
    accepted: [{ id: advisory.id, package: "pkg", untilPatched: true }],
    current: [advisory],
    releasesForPackage: () => patchReleases,
    today: "2026-10-03",
    now: new Date("2026-10-03T01:00:00Z"),
  };
  expect(lapsedAcceptances(options)).toHaveLength(1);
  expect(patchedAcceptanceWindows(options).at(0)?.lapsesAt).toBe(
    "2026-10-02T00:00:00.000Z",
  );
});
const auditBaseline = (expiresOn?: string): Baseline => ({
  note: "test",
  auditLevel: "high",
  accepted: [
    {
      id: advisory.id,
      severity: "high",
      package: "pkg",
      title: "test advisory",
      owner: "test owner",
      reason: "test acceptance",
      ...(expiresOn === undefined ? {} : { expiresOn }),
    },
  ],
});

const runCheck = async (
  advisories: Advisory[],
  accepted: Baseline,
  today: string,
  warningFormat: "github" | "plain" = "plain",
  releasesForPackage = async () => [
    {
      version: "1.4.0",
      installableSince: "2026-10-01T00:00:00.000Z",
    },
  ],
) => {
  const output: { info: string[]; warn: string[] } = { info: [], warn: [] };
  const info = spyOn(console, "info").mockImplementation((message) => {
    output.info.push(String(message));
  });
  const warn = spyOn(console, "warn").mockImplementation((message) => {
    output.warn.push(String(message));
  });
  const error = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const status = await check(advisories, {
      baseline: accepted,
      now: () => new Date(`${today}T00:00:00Z`),
      warningFormat,
      releasesForPackage,
    });
    return { ...output, status };
  } finally {
    info.mockRestore();
    warn.mockRestore();
    error.mockRestore();
  }
};

const runReleaseCheck = async (
  advisories: Advisory[],
  baseline: Baseline,
  previousAdvisories: Advisory[] = [],
  today = "2026-10-02",
) => {
  const output: { error: string[]; info: string[]; warn: string[] } = {
    error: [],
    info: [],
    warn: [],
  };
  const info = spyOn(console, "info").mockImplementation((message) => {
    output.info.push(String(message));
  });
  const warn = spyOn(console, "warn").mockImplementation((message) => {
    output.warn.push(String(message));
  });
  const error = spyOn(console, "error").mockImplementation((message) => {
    output.error.push(String(message));
  });
  try {
    const status = await checkRelease(advisories, previousAdvisories, {
      baseline,
      releasesForPackage: async () => [
        {
          version: "1.4.0",
          installableSince: "2026-10-01T00:00:00.000Z",
        },
      ],
      now: () => new Date(`${today}T00:00:00Z`),
      warningFormat: "plain",
    });
    return { ...output, status };
  } finally {
    info.mockRestore();
    warn.mockRestore();
    error.mockRestore();
  }
};

describe("release audit acceptance", () => {
  test("unexpired baselined advisories pass with one release warning each", async () => {
    const second = {
      ...currentAdvisory,
      id: "GHSA-dddd-eeee-ffff",
      package: "second-pkg",
    };
    const baseline = auditBaseline("2026-11-01");
    baseline.accepted.push({
      ...baseline.accepted[0]!,
      id: second.id,
      package: second.package,
    });
    const result = await runReleaseCheck([currentAdvisory, second], baseline);

    expect(result.status).toBe(0);
    expect(
      result.warn.filter((line) =>
        line.startsWith(
          "::warning title=Release dependency audit accepted advisory::",
        ),
      ),
    ).toHaveLength(2);
    expect(result.warn.join("\n")).toContain(
      "GHSA-aaaa-bbbb-cccc for pkg is accepted by test owner until 2026-11-01",
    );
  });

  test("a new advisory fails", async () => {
    const result = await runReleaseCheck([currentAdvisory], {
      ...auditBaseline("2026-11-01"),
      accepted: [],
    });
    expect(result.status).toBe(1);
  });

  test("an expired acceptance fails", async () => {
    const result = await runReleaseCheck(
      [currentAdvisory],
      auditBaseline("2026-10-01"),
    );
    expect(result.status).toBe(2);
    expect(result.error.join("\n")).toContain(advisory.id);
  });

  test("an untilPatched-only acceptance fails naming the advisory", async () => {
    const baseline = auditBaseline();
    baseline.accepted[0]!.untilPatched = true;
    const result = await runReleaseCheck([currentAdvisory], baseline);
    expect(result.status).toBe(2);
    expect(result.error.join("\n")).toContain(advisory.id);
    expect(result.error.join("\n")).toContain("must have expiresOn");
  });

  test("a placeholder owner fails naming the advisory", async () => {
    const baseline = auditBaseline("2026-11-01");
    baseline.accepted[0]!.owner = "TODO: owner";
    const result = await runReleaseCheck([currentAdvisory], baseline);
    expect(result.status).toBe(2);
    expect(result.error.join("\n")).toContain(advisory.id);
    expect(result.error.join("\n")).toContain("non-placeholder owner");
  });
});

describe("release audit delta", () => {
  test("a carried advisory warns without a baseline entry", async () => {
    const result = await runReleaseCheck(
      [currentAdvisory],
      { ...auditBaseline(), accepted: [] },
      [currentAdvisory],
    );

    expect(result.status).toBe(0);
    expect(result.warn.join("\n")).toContain(advisory.id);
    expect(result.warn.join("\n")).toContain("production already carries");
    expect(result.warn.join("\n")).toContain(
      "Add a baseline entry with an owner and an expiry",
    );
  });

  test("a carried advisory warning names its baseline owner and expiry", async () => {
    const result = await runReleaseCheck(
      [currentAdvisory],
      auditBaseline("2026-11-01"),
      [currentAdvisory],
    );

    expect(result.status).toBe(0);
    expect(result.warn.join("\n")).toContain("test owner");
    expect(result.warn.join("\n")).toContain("2026-11-01");
  });

  test("an added advisory is refused unless release-grade acceptance covers it", async () => {
    const refused = await runReleaseCheck([currentAdvisory], {
      ...auditBaseline(),
      accepted: [],
    });
    const accepted = await runReleaseCheck(
      [currentAdvisory],
      auditBaseline("2026-11-01"),
    );

    expect(refused.status).toBe(1);
    expect(accepted.status).toBe(0);
  });

  test("matching ids in different packages are separate advisories", async () => {
    const result = await runReleaseCheck(
      [currentAdvisory],
      { ...auditBaseline(), accepted: [] },
      [{ ...currentAdvisory, package: "other-pkg" }],
    );

    expect(result.status).toBe(1);
    expect(result.warn.join("\n")).not.toContain("production already carries");
  });

  test("an advisory absent from the release is reported as fixed", async () => {
    const result = await runReleaseCheck(
      [],
      { ...auditBaseline(), accepted: [] },
      [currentAdvisory],
    );

    expect(result.status).toBe(0);
    expect(result.info.join("\n")).toContain(`fixed ${advisory.id} for pkg`);
  });

  test("the release runner audits both trees and fails closed on the previous tree", async () => {
    const calls: (string | undefined)[] = [];
    const status = await executeReleaseAudit({
      audit: async (cwd) => {
        calls.push(cwd);
        if (cwd === undefined) {
          return [currentAdvisory];
        }
        throw new AuditCommandError("previous audit failed");
      },
      gitFile: async (_revision, file) => `${file} fixture`,
      previousReleaseTag: async () => "v1.2.3",
    })
      .then(() => -1)
      .catch((error: unknown) => {
        expect(error).toBeInstanceOf(AuditCommandError);
        expect(String(error)).toContain("previous release v1.2.3");
        return 3;
      });

    expect(status).toBe(3);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toBeUndefined();
    expect(calls[1]).toContain("stella-release-audit-");
  });

  test("without a previous release every advisory counts as added", async () => {
    const output = spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const status = await executeReleaseAudit({
        audit: async () => [currentAdvisory],
        previousReleaseTag: async () => undefined,
      });
      expect(status).toBe(1);
    } finally {
      output.mockRestore();
    }
  });
});

describe("audit acceptance expiry", () => {
  test("an accepted advisory is reported without failing", async () => {
    const result = await runCheck(
      [currentAdvisory],
      auditBaseline("2026-11-01"),
      "2026-10-02",
    );
    expect(result.status).toBe(0);
    expect(
      result.info.some((line) => line.includes("accepted until 2026-11-01")),
    ).toBe(true);
    expect(result.info.some((line) => line.includes("owner: test owner"))).toBe(
      true,
    );
  });

  test("an installable patch reports its grace window before lapse", async () => {
    const baseline = auditBaseline("2026-11-01");
    baseline.accepted[0]!.untilPatched = true;
    const result = await runCheck(
      [currentAdvisory],
      baseline,
      "2026-10-02",
      "plain",
      async () => [
        {
          version: "1.4.1",
          installableSince: "2026-10-02T00:00:00.000Z",
        },
      ],
    );
    expect(result.status).toBe(0);
    expect(result.info).toContain(
      `${advisory.id} for pkg: patch installable since 2026-10-02T00:00:00.000Z, lapses at 2026-10-03T00:00:00.000Z`,
    );
  });

  test("a new advisory is reported and fails", async () => {
    const newBaseline = { ...auditBaseline(), accepted: [] };
    const newResult = await runCheck(
      [currentAdvisory],
      newBaseline,
      "2026-10-02",
    );
    expect(newResult.status).toBe(1);
    expect(newResult.info.some((line) => line.endsWith("NEW"))).toBe(true);
  });

  test("an acceptance expiring in three days warns", async () => {
    const result = await runCheck(
      [currentAdvisory],
      auditBaseline("2026-10-05"),
      "2026-10-02",
    );
    expect(result.status).toBe(0);
    expect(result.warn).toEqual([
      "WARNING: GHSA-aaaa-bbbb-cccc for pkg is accepted until 2026-10-05; review or remediate it before expiry.",
    ]);
  });

  test("an expiring acceptance warns as a GitHub annotation in Actions output", async () => {
    const result = await runCheck(
      [currentAdvisory],
      auditBaseline("2026-10-05"),
      "2026-10-02",
      "github",
    );
    expect(result.status).toBe(0);
    expect(result.warn).toEqual([
      "::warning title=Dependency audit acceptance expiring::GHSA-aaaa-bbbb-cccc for pkg is accepted until 2026-10-05; review or remediate it before expiry.",
    ]);
  });

  test("an acceptance expiring in ten days does not warn", () => {
    expect(
      expiringAcceptances({
        accepted: auditBaseline("2026-10-12").accepted,
        current: [advisory],
        today: "2026-10-02",
      }),
    ).toEqual([]);
  });

  test("an expired acceptance fails", async () => {
    const result = await runCheck(
      [currentAdvisory],
      auditBaseline("2026-10-01"),
      "2026-10-02",
    );
    expect(result.status).toBe(2);
    expect(result.info.some((line) => line.endsWith("LAPSED"))).toBe(true);
  });

  test("routine checks warn after date expiry while owner changes refuse it", async () => {
    const baseline = auditBaseline("2026-10-01");
    const options = { baseline, now: () => new Date("2026-10-02T00:00:00Z") };
    expect(
      await check([currentAdvisory], { ...options, enforceDateExpiry: false }),
    ).toBe(0);
    expect(
      await check([currentAdvisory], { ...options, enforceDateExpiry: true }),
    ).toBe(2);
    expect(
      expiringAcceptances({
        accepted: baseline.accepted,
        current: [currentAdvisory],
        today: "2026-10-02",
      }),
    ).toHaveLength(1);
  });

  test("routine checks still fail on invalid expiry and untilPatched terms", async () => {
    const options = {
      now: () => new Date("2026-10-02T00:00:00Z"),
      enforceDateExpiry: false,
    };
    expect(
      await check([currentAdvisory], {
        ...options,
        baseline: auditBaseline("not-a-date"),
      }),
    ).toBe(2);
    const baseline = auditBaseline("2026-10-01");
    baseline.accepted = baseline.accepted.map((entry) => ({
      ...entry,
      untilPatched: true,
    }));
    expect(
      await check([currentAdvisory], {
        ...options,
        baseline,
        releasesForPackage: async () => [
          {
            version: "1.4.1",
            installableSince: "2026-10-01T00:00:00.000Z",
          },
        ],
      }),
    ).toBe(2);
  });

  test("an acceptance without terms never lapses", () => {
    expect(
      lapsedAcceptances({
        accepted: [{ id: advisory.id, package: "pkg" }],
        current: [advisory],
        today: "2099-01-01",
        now: new Date("2099-01-01T00:00:00Z"),
        releasesForPackage: releases(undefined),
      }),
    ).toEqual([]);
  });

  test("an acceptance lapses after its expiry date, not on it", () => {
    const accepted = [
      { id: advisory.id, package: "pkg", expiresOn: "2026-11-01" },
    ];
    for (const today of ["2026-10-02", "2026-11-01"]) {
      expect(
        lapsedAcceptances({
          accepted,
          current: [advisory],
          today,
          now: new Date(`${today}T00:00:00Z`),
          releasesForPackage: releases("1.4.0"),
        }),
      ).toEqual([]);
    }
    expect(
      lapsedAcceptances({
        accepted,
        current: [advisory],
        today: "2026-11-02",
        now: new Date("2026-11-02T00:00:00Z"),
        releasesForPackage: releases("1.4.0"),
      }).map(({ reason }) => reason),
    ).toEqual(["the acceptance expired on 2026-11-01"]);
  });

  test("a malformed or impossible expiry date fails closed", () => {
    for (const expiresOn of ["1 Nov 2026", "2026-13-45", "2026-02-30", ""]) {
      expect(
        lapsedAcceptances({
          accepted: [{ id: advisory.id, package: "pkg", expiresOn }],
          current: [advisory],
          today: "2026-10-02",
          now: new Date("2026-10-02T00:00:00Z"),
          releasesForPackage: releases("1.4.0"),
        }),
        expiresOn,
      ).toHaveLength(1);
    }
    expect(
      lapsedAcceptances({
        accepted: [
          { id: advisory.id, package: "pkg", expiresOn: "2028-02-29" },
        ],
        current: [advisory],
        today: "2026-10-02",
        now: new Date("2026-10-02T00:00:00Z"),
        releasesForPackage: releases("1.4.0"),
      }),
    ).toEqual([]);
  });

  test("a non-boolean untilPatched fails closed", () => {
    for (const untilPatched of ["true", 1, null]) {
      expect(
        lapsedAcceptances({
          accepted: [{ id: advisory.id, package: "pkg", untilPatched }],
          current: [advisory],
          today: "2026-10-02",
          now: new Date("2026-10-02T00:00:00Z"),
          releasesForPackage: releases("1.4.0"),
        }).map(({ reason }) => reason),
      ).toEqual(["untilPatched must be true or false"]);
    }
  });

  test("untilPatched lapses once an installable release is outside the vulnerable range", () => {
    const accepted = [{ id: advisory.id, package: "pkg", untilPatched: true }];
    expect(
      lapsedAcceptances({
        accepted,
        current: [advisory],
        today: "2026-10-02",
        now: new Date("2026-10-02T00:00:00Z"),
        releasesForPackage: releases("1.4.0"),
      }),
    ).toEqual([]);
    const lapsed = lapsedAcceptances({
      accepted,
      current: [advisory],
      today: "2026-10-02",
      now: new Date("2026-10-02T00:00:01Z"),
      releasesForPackage: releases("1.4.1"),
    });
    expect(lapsed).toHaveLength(1);
    expect(lapsed[0]?.reason).toContain("has been installable since");
  });

  test("untilPatched fails closed when the lookup or the range is missing", () => {
    const accepted = [{ id: advisory.id, package: "pkg", untilPatched: true }];
    expect(
      lapsedAcceptances({
        accepted,
        current: [advisory],
        today: "2026-10-02",
        now: new Date("2026-10-02T00:00:00Z"),
        releasesForPackage: releases(undefined),
      }),
    ).toHaveLength(1);
    expect(
      lapsedAcceptances({
        accepted,
        current: [{ id: advisory.id, vulnerableVersions: "" }],
        today: "2026-10-02",
        now: new Date("2026-10-02T00:00:00Z"),
        releasesForPackage: releases("1.4.0"),
      }),
    ).toHaveLength(1);
  });

  test("an acceptance never lapses once its advisory is no longer reported", () => {
    for (const terms of [
      {},
      { untilPatched: true },
      { expiresOn: "2026-11-01" },
      // Expired and stale: nothing is left to fail on.
      { expiresOn: "2026-10-01", untilPatched: true },
    ]) {
      expect(
        lapsedAcceptances({
          accepted: [{ id: advisory.id, package: "pkg", ...terms }],
          current: [],
          today: "2026-10-02",
          now: new Date("2026-10-02T00:00:00Z"),
          releasesForPackage: releases(undefined),
        }),
      ).toEqual([]);
    }
  });

  test("a stale acceptance warns and flags remediation without failing", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "dependency-audit-"));
    const output = path.join(directory, "github-output");
    testState.setEnv("GITHUB_OUTPUT", output);
    try {
      const result = await runCheck(
        [],
        auditBaseline("2026-10-01"),
        "2026-10-02",
        "github",
      );
      expect(result.status).toBe(0);
      expect(result.warn).toEqual([
        "::warning title=Dependency audit acceptance stale::GHSA-aaaa-bbbb-cccc for pkg is accepted but no longer reported; the scheduled remediation removes the acceptance (bun scripts/dependency-audit.ts --prune-baseline).",
      ]);
      expect(await Bun.file(output).text()).toBe("stale_acceptance=true\n");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("a new advisory still fails next to a stale acceptance", async () => {
    const other: Advisory = { ...currentAdvisory, id: "GHSA-dddd-eeee-ffff" };
    const result = await runCheck([other], auditBaseline(), "2026-10-02");
    expect(result.status).toBe(1);
    expect(result.info.some((line) => line.endsWith("NEW"))).toBe(true);
    expect(result.warn).toHaveLength(1);
  });

  test("every committed untilPatched acceptance also has an expiry date", async () => {
    // untilPatched lapses through a registry lookup; the date makes sure an
    // acceptance still ends if no fix is ever published.
    const baseline: unknown = await Bun.file(
      new URL("dependency-audit-baseline.json", import.meta.url),
    ).json();
    const accepted =
      typeof baseline === "object" &&
      baseline !== null &&
      "accepted" in baseline &&
      Array.isArray(baseline.accepted)
        ? baseline.accepted
        : [];
    const temporary = accepted.filter(
      (entry: unknown) =>
        typeof entry === "object" &&
        entry !== null &&
        "untilPatched" in entry &&
        entry.untilPatched === true,
    );
    // An empty set is a valid baseline: the last temporary acceptance lapses
    // once its advisory is fixed or no longer reported.
    for (const entry of temporary) {
      const expiresOn =
        typeof entry === "object" && entry !== null && "expiresOn" in entry
          ? entry.expiresOn
          : undefined;
      expect(typeof expiresOn === "string" ? expiresOn : "").toMatch(
        /^\d{4}-\d{2}-\d{2}$/u,
      );
    }
  });

  test.each([
    {
      field: "owner",
      owner: "  TODO: owner",
      reason: "test acceptance",
    },
    {
      field: "owner",
      owner: " TODO_owner",
      reason: "test acceptance",
    },
    {
      field: "reason",
      owner: "test owner",
      reason: "todo: document why this is accepted.",
    },
    {
      field: "reason",
      owner: "test owner",
      reason: "todoreason",
    },
  ])(
    "a baseline entry with a placeholder $field fails closed",
    async (entry) => {
      const temporary = mkdtempSync(path.join(tmpdir(), "dependency-audit-"));
      const baselinePath = path.join(temporary, "baseline.json");
      await Bun.write(
        baselinePath,
        JSON.stringify({
          note: "test",
          auditLevel: "high",
          accepted: [
            {
              id: advisory.id,
              severity: "high",
              package: "pkg",
              title: "test advisory",
              owner: entry.owner,
              reason: entry.reason,
            },
          ],
        }),
      );
      try {
        expect(await rejectionOf(readBaseline(baselinePath))).toHaveProperty(
          "message",
          expect.stringContaining(
            `${advisory.id} must have a non-placeholder ${entry.field}`,
          ),
        );
      } finally {
        rmSync(temporary, { force: true, recursive: true });
      }
    },
  );

  test("pruning removes only the acceptance whose advisory is no longer reported", async () => {
    const temporary = mkdtempSync(path.join(tmpdir(), "dependency-audit-"));
    const baselinePath = path.join(temporary, "baseline.json");
    const reported = {
      id: "GHSA-aaaa-bbbb-cccc",
      owner: "security",
      severity: "high",
      package: "kept",
      title: "Still reported",
      reason: "No patched release is reachable yet.",
      expiresOn: "2099-01-01",
    };
    const stale = {
      id: "GHSA-dddd-eeee-ffff",
      owner: "security",
      severity: "critical",
      package: "gone",
      title: "No longer reported",
      reason: "Dropped by the dependency bump.",
      untilPatched: true,
    };
    const baseline = {
      note: "Reviewed acceptances.",
      auditLevel: "high",
      accepted: [reported, stale],
    };
    await Bun.write(baselinePath, JSON.stringify(baseline));
    const stillReported: Advisory = {
      id: reported.id,
      severity: reported.severity,
      package: reported.package,
      title: reported.title,
      vulnerableVersions: "<=1.4.0",
    };
    try {
      await pruneBaseline([stillReported], baselinePath);
      expect(await Bun.file(baselinePath).json()).toEqual({
        ...baseline,
        accepted: [reported],
      });
      // Nothing stale left: a second prune leaves the file as it is.
      const pruned = await Bun.file(baselinePath).text();
      await pruneBaseline([stillReported], baselinePath);
      expect(await Bun.file(baselinePath).text()).toBe(pruned);
    } finally {
      rmSync(temporary, { force: true, recursive: true });
    }
  });

  test("a baseline entry with a real owner and reason is accepted", async () => {
    const temporary = mkdtempSync(path.join(tmpdir(), "dependency-audit-"));
    const baselinePath = path.join(temporary, "baseline.json");
    const baseline = auditBaseline();
    await Bun.write(baselinePath, JSON.stringify(baseline));
    try {
      expect(await readBaseline(baselinePath)).toEqual(baseline);
    } finally {
      rmSync(temporary, { force: true, recursive: true });
    }
  });
});

const auditJson = JSON.stringify({
  advisories: {
    pkg: [
      {
        github_advisory_id: advisory.id,
        severity: "high",
        title: "test advisory",
        vulnerable_versions: "<=1.4.0",
      },
    ],
  },
});

describe("advisory service retries", () => {
  test("a 503 followed by success returns advisories", async () => {
    const results = [
      { exitCode: 1, stderr: "POST advisory bulk - 503", stdout: "" },
      { exitCode: 0, stderr: "", stdout: auditJson },
    ];
    const delays: number[] = [];
    const advisories = await collectGatedAdvisories({
      delay: async (milliseconds) => {
        delays.push(milliseconds);
      },
      run: async () => results.shift() ?? panicUnexpectedAttempt(),
    });
    expect(advisories).toEqual([currentAdvisory]);
    expect(delays).toEqual([10_000]);
  });

  test("three 503 responses raise the final audit error", async () => {
    let attempts = 0;
    expect(
      await rejectionOf(
        collectGatedAdvisories({
          delay: async () => undefined,
          run: async () => {
            attempts += 1;
            return {
              exitCode: 1,
              stderr: "POST advisory bulk - 503",
              stdout: "",
            };
          },
        }),
      ),
    ).toBeInstanceOf(AuditCommandError);
    expect(attempts).toBe(3);
  });

  test("non-transient failures do not retry", async () => {
    for (const result of [
      { exitCode: 0, stderr: "", stdout: "not JSON" },
      { exitCode: 1, stderr: "permission denied", stdout: "" },
    ]) {
      let attempts = 0;
      expect(
        await rejectionOf(
          collectGatedAdvisories({
            delay: async () => undefined,
            run: async () => {
              attempts += 1;
              return result;
            },
          }),
        ),
      ).toBeInstanceOf(AuditCommandError);
      expect(attempts).toBe(1);
    }
  });
});

describe("CLI exit codes", () => {
  test.each([
    { error: new BaselineError("invalid baseline"), status: 3 },
    { error: new AuditCommandError("audit failed"), status: 3 },
    { error: new Error("unexpected failure"), status: 4 },
  ])("maps $error.name to exit $status", async ({ error, status }) => {
    expect(
      await runDependencyAuditCli(async () => {
        throw error;
      }),
    ).toBe(status);
  });
});

const panicUnexpectedAttempt = (): never => {
  throw new Error("unexpected extra audit attempt");
};

describe("acceptance identity", () => {
  test("an acceptance covers only the package it names, even for a shared GHSA", async () => {
    const otherPackage = { ...currentAdvisory, package: "pkg-b" };
    const baseline = auditBaseline("2026-11-01");

    const release = await runReleaseCheck(
      [currentAdvisory, otherPackage],
      baseline,
    );
    expect(release.status).not.toBe(0);
    expect(release.info.join("\n")).toContain("pkg-b");

    const gate = await runCheck(
      [currentAdvisory, otherPackage],
      baseline,
      "2026-10-02",
    );
    expect(gate.status).not.toBe(0);
    expect(
      gate.info.filter((line) => line.endsWith("NEW")).join("\n"),
    ).toContain("pkg-b");

    const accepted = await runCheck([currentAdvisory], baseline, "2026-10-02");
    expect(accepted.status).toBe(0);
  });
});

test("baseline regeneration preserves scoped terms for each advisory identity", async () => {
  const temporary = mkdtempSync(path.join(tmpdir(), "dependency-audit-"));
  const baselinePath = path.join(temporary, "baseline.json");
  const baseline = auditBaseline("2026-11-01");
  baseline.accepted = ["first", "second"].map((name) => ({
    id: currentAdvisory.id,
    severity: currentAdvisory.severity,
    title: currentAdvisory.title,
    package: name,
    owner: name,
    reason: `Reviewed ${name}`,
    expiresOn: "2026-11-01",
    affectedPaths: [`parent/${name}`],
  }));
  try {
    await Bun.write(baselinePath, JSON.stringify(baseline));
    await writeBaseline(
      baseline.accepted.map((entry) => ({
        ...entry,
        vulnerableVersions: "<=1.4.0",
      })),
      baselinePath,
    );
    expect((await readBaseline(baselinePath)).accepted).toEqual(
      baseline.accepted,
    );
  } finally {
    rmSync(temporary, { force: true, recursive: true });
  }
});

test("one advisory reported once per release line keeps every line's range", async () => {
  const entry = (vulnerableVersions: string, severity: string) => ({
    url: "https://github.com/advisories/GHSA-37g9-w4hg-h9qr",
    severity,
    title: "ws advisory",
    vulnerable_versions: vulnerableVersions,
  });
  const stdout = JSON.stringify({
    ws: [
      entry(">=8.0.0 <8.23.0", "high"),
      entry(">=7.0.0 <7.5.14", "critical"),
      entry(">=8.0.0 <8.23.0", "high"),
    ],
  });
  const advisories = await collectGatedAdvisories({
    delay: async () => undefined,
    run: async () => ({ exitCode: 1, stderr: "", stdout }),
  });
  expect(advisories).toEqual([
    {
      id: "GHSA-37g9-w4hg-h9qr",
      severity: "critical",
      package: "ws",
      title: "ws advisory",
      vulnerableVersions: ">=8.0.0 <8.23.0 || >=7.0.0 <7.5.14",
    },
  ]);
  const range = advisories.at(0)?.vulnerableVersions ?? "";
  expect(Bun.semver.satisfies("7.5.13", range)).toBe(true);
  expect(Bun.semver.satisfies("7.5.14", range)).toBe(false);
});
