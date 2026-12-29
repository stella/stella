import { panic } from "better-result";
import { expect, test } from "bun:test";
import * as fc from "fast-check";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { assertProperty } from "@stll/property-testing";

import { DOC_SOURCE_EXCLUSIONS } from "../.claude/mcp/doc-sources";
import { waiverKey } from "./dated-waiver-core";
import { waiverEntryFields } from "./dated-waiver-entry";
import {
  changedWaiverKeys,
  collectWaivers,
  type DatedWaiver,
  DAY_MS,
  DOC_SOURCE_FILE,
  docProbeUrl,
  dueWaivers,
  dueWaiverWarnings,
  expiredWaiverAnnotations,
  expiredWaiverFailures,
  expiryInstant,
  isExpiryPolicySource,
  loadWaivers,
  PENDING_CONTRACT_MIGRATIONS_SOURCE,
  type ProbeKind,
  readTestQuarantines,
  RECHECK_INSTRUCTIONS,
  uncoveredExpirySources,
} from "./dated-waivers";
import {
  type QuarantineEntry,
  REGISTRY_FILE as FLAKY_TEST_QUARANTINE_FILE,
  serializeRegistry,
} from "./flaky-test-quarantine";

const doc = {
  dependency: "doc-package",
  reason: "no-llms-txt",
  explanation: "https://example.com/llms.txt returns 404",
  checkedAt: "2026-09-06T00:00:00.000Z",
  expiresAt: "2026-10-06T00:00:00.000Z",
} as const;
const flaky = {
  id: "packages/example/src/b.test.ts::group > flaky case",
  owner: "octocat",
  reason: "Fails intermittently.",
  created: "2026-09-25",
  expires: "2026-10-05",
} satisfies QuarantineEntry;
const sources = {
  [DOC_SOURCE_FILE]: 'const exclusions = ["doc-package"];',
  [FLAKY_TEST_QUARANTINE_FILE]: serializeRegistry({ entries: [flaky] }),
  "bunfig.toml":
    '[install]\nminimumReleaseAgeExcludes = [\n "new-package", # quarantine-expires: 2026-10-02T01:02:03.000Z\n]\n',
  "scripts/dependency-audit-baseline.json":
    '{"accepted":[{"id":"GHSA-test","expiresOn":"2026-10-03"}]}',
  "scripts/suppression-waivers.json": JSON.stringify({
    waivers: [
      {
        id: "SW-0001",
        kind: "temporary",
        rule: "test/test",
        file: "example.ts",
        symbol: "example",
        count: 1,
        reason: "Fixture invariant",
        evidence: "example.test.ts",
        expires: "2026-10-04",
      },
    ],
  }),
  [PENDING_CONTRACT_MIGRATIONS_SOURCE]:
    'const migrations = [{ name: "pending-contract", expiresAt: "2026-10-01" }];',
};
const read = (file: string) => new Map(Object.entries(sources)).get(file) ?? "";
const inventory = () =>
  collectWaivers({
    read,
    docs: [doc],
    audit: [{ id: "GHSA-test", package: "pkg", expiresOn: "2026-10-03" }],
    bunfigs: ["bunfig.toml"],
    releaseAgeSources: {
      "docker-compose.yml":
        "command: bun install --minimum-release-age 0\n# release-age-quarantine-exception: 2026-10-05T01:00:00.000Z",
    },
  });

test("owner inventory orders preserved deadlines by expiry and declares concrete stress commands", () => {
  const entries = inventory();
  expect(entries.map(({ kind, expiresAt }) => ({ kind, expiresAt }))).toEqual([
    {
      kind: "release-age-exclusion",
      expiresAt: "2026-10-02T01:02:03.000Z",
    },
    { kind: "dependency-audit", expiresAt: "2026-10-03" },
    { kind: "suppression-waiver", expiresAt: "2026-10-04" },
    {
      kind: "release-age-exception",
      expiresAt: "2026-10-05T01:00:00.000Z",
    },
    { kind: "no-llms-txt", expiresAt: doc.expiresAt },
  ]);
  // Date-only waivers lapse at the following UTC midnight. Keep this fixture's
  // exact timestamp later so its order exercises expiry rather than tie breaks.
  let previous = Number.NEGATIVE_INFINITY;
  for (const { expiresAt } of entries) {
    const deadline = Date.parse(expiryInstant(expiresAt));
    expect(deadline).toBeGreaterThan(previous);
    previous = deadline;
  }
  expect(
    entries.find(({ kind }) => kind === "release-age-exclusion")?.probe.command,
  ).toEqual([
    "bun",
    "scripts/check-lockfile-release-ages.ts",
    "--all",
    "--package",
    "new-package",
  ]);
  expect(
    entries.find(({ kind }) => kind === "suppression-waiver")?.probe.attempts,
  ).toBe(1);
  expect(
    entries.find(({ kind }) => kind === "no-llms-txt")?.probe.attempts,
  ).toBe(3);
});
test("complete owner UTC day and exact five-day grace boundary are preserved", () => {
  const entries = inventory().filter(({ kind }) => kind === "dependency-audit");
  expect(expiryInstant("2026-10-03")).toBe("2026-10-04T00:00:00.000Z");
  expect(dueWaivers(entries, new Date("2026-10-03T23:59:59.999Z"), 0)).toEqual(
    [],
  );
  expect(dueWaivers(entries, new Date("2026-10-04T00:00:00.000Z"), 0)).toEqual(
    entries,
  );
  const boundary = Date.parse(expiryInstant("2026-10-03")) - 5 * DAY_MS;
  expect(dueWaivers(entries, new Date(boundary))).toEqual(entries);
  expect(dueWaivers(entries, new Date(boundary - 1))).toEqual([]);
});
test("an elapsed waiver annotates the change instead of failing it", () => {
  const entries = inventory();
  const exclusionLine = entries.find(
    ({ kind }) => kind === "release-age-exclusion",
  )?.line;
  expect(exclusionLine).toBeNumber();
  expect(
    expiredWaiverAnnotations(entries, new Date("2026-10-02T01:02:02.999Z")),
  ).toEqual([]);
  const annotations = expiredWaiverAnnotations(
    entries,
    new Date("2026-10-02T01:02:03.000Z"),
  );
  expect(annotations).toHaveLength(1);
  expect(annotations[0]).toStartWith(
    `::warning file=bunfig.toml,line=${String(exclusionLine)}::`,
  );
  expect(annotations[0]).toContain(
    "new-package (release-age-exclusion) expired at 2026-10-02T01:02:03.000Z",
  );
  expect(
    expiredWaiverAnnotations(entries, new Date("2026-10-07T00:00:00.000Z")),
  ).toHaveLength(
    entries.filter(({ kind }) => kind === "release-age-exclusion").length,
  );
  expect(
    expiredWaiverFailures(entries, new Date("2026-10-02T01:02:03.000Z")),
  ).toEqual([]);
});
test("a due waiver warns ahead of its date and fails only the change touching that entry", () => {
  const entries = inventory().filter(({ kind }) => kind === "no-llms-txt");
  const unrelated = new Set<string>();
  const owner = new Set(entries.map(waiverKey));
  expect(
    dueWaiverWarnings(entries, new Date("2026-09-30T23:59:59.999Z"), unrelated),
  ).toEqual([]);
  const ahead = dueWaiverWarnings(
    entries,
    new Date("2026-10-01T00:00:00.000Z"),
    owner,
  );
  expect(ahead).toHaveLength(1);
  expect(ahead[0]).toStartWith(`::warning file=${DOC_SOURCE_FILE},line=`);
  expect(ahead[0]).toContain("doc-package (no-llms-txt) expires at");

  const elapsed = new Date("2026-10-06T00:00:00.000Z");
  expect(dueWaiverWarnings(entries, elapsed, unrelated)).toHaveLength(1);
  expect(expiredWaiverFailures(entries, elapsed, unrelated)).toEqual([]);
  expect(dueWaiverWarnings(entries, elapsed, owner)).toEqual([]);
  expect(expiredWaiverFailures(entries, elapsed, owner)).toEqual([
    `${DOC_SOURCE_FILE}:${String(entries[0]?.line)} dated waiver expired: doc-package`,
  ]);
});
// The recheck reads the first llms.txt URL an explanation names; without one
// the waiver could only ever expire, never be rechecked.
test("every documentation waiver names the llms.txt its recheck probes", () => {
  for (const { dependency, explanation } of DOC_SOURCE_EXCLUSIONS) {
    expect({ dependency, url: docProbeUrl(explanation) }).toEqual({
      dependency,
      url: expect.stringMatching(/^https:\/\/\S+\/llms\.txt$/u),
    });
  }
});
test("an elapsed flaky-test quarantine annotates the change gate instead of failing it", () => {
  const entries = collectWaivers({
    read,
    docs: [],
    audit: [],
    bunfigs: [],
    releaseAgeSources: {},
    flakyTestQuarantines: [flaky],
  }).filter(({ kind }) => kind === "flaky-test-quarantine");
  expect(
    entries.map(({ kind, line, probe }) => ({ kind, line, probe })),
  ).toEqual([
    {
      kind: "flaky-test-quarantine",
      line: 4,
      probe: {
        command: [
          "bun",
          "--cwd=packages/example",
          "run",
          "test",
          "--",
          "src/b.test.ts",
          "-t",
          "flaky case",
        ],
        attempts: 20,
      },
    },
  ]);
  const elapsed = new Date("2026-10-06T00:00:00.000Z");
  expect(
    expiredWaiverAnnotations(entries, new Date("2026-10-05T23:59:59.999Z")),
  ).toEqual([]);
  expect(expiredWaiverFailures(entries, elapsed)).toEqual([]);
  expect(expiredWaiverAnnotations(entries, elapsed)).toEqual([
    `::warning file=${FLAKY_TEST_QUARANTINE_FILE},line=4::${flaky.id} (flaky-test-quarantine) expired at 2026-10-05; ${RECHECK_INSTRUCTIONS["flaky-test-quarantine"]}`,
  ]);
});

test("an elapsed test quarantine and other elapsed waivers still fail the check", () => {
  const quarantine = readTestQuarantines({
    "packages/example/src/a.test.ts":
      'import { test } from "bun:test";\n// test-quarantine-expires: 2026-10-05T00:00:00.000Z\ntest.skip("a case", () => {});',
  });
  const entries = [...inventory(), ...quarantine];
  expect(
    expiredWaiverFailures(entries, new Date("2026-10-04T23:59:59.999Z")).some(
      (failure) => failure.endsWith("dated waiver expired: a case"),
    ),
  ).toBe(false);
  const failures = expiredWaiverFailures(
    entries,
    new Date("2026-10-05T00:00:00.000Z"),
  );
  expect(failures).toContain(
    "packages/example/src/a.test.ts:3 dated waiver expired: a case",
  );
  const allElapsed = expiredWaiverFailures(
    entries,
    new Date("2026-10-07T00:00:00.000Z"),
  );
  expect(allElapsed).toHaveLength(
    entries.filter(
      ({ kind }) =>
        kind !== "release-age-exclusion" && kind !== "dependency-audit",
    ).length,
  );
  expect(allElapsed.some((failure) => failure.includes("new-package"))).toBe(
    false,
  );
});
test("a test quarantine after a lone CR or a line separator keeps one line number", () => {
  const source =
    'import { test } from "bun:test";\r/* a */\u2028// test-quarantine-expires: 2026-10-05T00:00:00.000Z\ntest.skip("a case", () => {});';
  const [quarantine] = readTestQuarantines({
    "packages/example/src/a.test.ts": source,
  });
  if (quarantine === undefined) {
    throw new Error("the fixture holds one quarantine");
  }
  expect(quarantine.line).toBe(4);
  expect(waiverEntryFields(quarantine, source)).toMatchObject({
    expiresAt: "2026-10-05T00:00:00.000Z",
  });
});
test("an expired waiver fails a change only when the change touches its identity", () => {
  const quarantine = readTestQuarantines({
    "packages/example/src/a.test.ts":
      'import { test } from "bun:test";\n// test-quarantine-expires: 2026-10-05T00:00:00.000Z\ntest.skip("a case", () => {});',
  });
  const entries = [...inventory(), ...quarantine];
  const later = new Date("2026-10-07T00:00:00.000Z");
  const all = expiredWaiverFailures(entries, later);
  expect(all.length).toBeGreaterThan(1);
  // An unrelated change never fails on time alone.
  expect(
    expiredWaiverFailures(
      entries,
      later,
      new Set(["apps/web/src/unrelated.ts"]),
    ),
  ).toEqual([]);
  expect(expiredWaiverFailures(entries, later, new Set())).toEqual([]);
  // Editing the quarantined test fails exactly that waiver's expiry.
  expect(
    expiredWaiverFailures(entries, later, new Set(quarantine.map(waiverKey))),
  ).toEqual(["packages/example/src/a.test.ts:3 dated waiver expired: a case"]);
  const suppression = expiredWaiverFailures(
    entries,
    later,
    new Set(
      entries
        .filter(({ kind }) => kind === "suppression-waiver")
        .map(waiverKey),
    ),
  );
  expect(suppression.length).toBeGreaterThan(0);
  expect(
    suppression.every((failure) =>
      failure.startsWith("scripts/suppression-waivers.json:"),
    ),
  ).toBe(true);
});

test("an expired pending contract fails its entry change and the full check only", () => {
  const entries = collectWaivers({
    read,
    docs: [],
    audit: [],
    bunfigs: [],
    releaseAgeSources: {},
    pendingContractMigrations: [
      { name: "pending-contract", expiresAt: "2026-10-01" },
    ],
  });
  const now = new Date("2026-10-03T00:00:00.000Z");
  const expected = `${PENDING_CONTRACT_MIGRATIONS_SOURCE}:1 dated waiver expired: pending-contract`;
  expect(expiredWaiverFailures(entries, now)).toEqual([expected]);
  expect(
    expiredWaiverFailures(entries, now, new Set(entries.map(waiverKey))),
  ).toEqual([expected]);
  expect(
    expiredWaiverFailures(entries, now, new Set(["apps/web/src/unrelated.ts"])),
  ).toEqual([]);
});

test("impossible dates, missing anchors and new expiry-bearing owners fail closed", () => {
  for (const value of ["2026-02-30", "2026-02-30T00:00:00.000Z", "tomorrow"]) {
    expect(() => expiryInstant(value)).toThrow("Invalid dated waiver expiry");
  }
  expect(() =>
    collectWaivers({
      read,
      docs: [{ ...doc, dependency: "missing" }],
      audit: [],
      bunfigs: [],
      releaseAgeSources: {},
    }),
  ).toThrow("source anchor missing");
  expect(
    uncoveredExpirySources(
      {
        "apps/example/src/deadline.ts": 'expiresAt: "2026-10-03"',
        "new.json": '{"expiresOn":"2026-10-02"}',
        "known.ts": 'expiresAt: "2026-10-02"',
        "history.json": '{"recordedAt":"2026-10-02"}',
      },
      new Set(["known.ts"]),
    ),
  ).toEqual(["apps/example/src/deadline.ts", "new.json"]);
});
test("expiry census skips tests and fixtures in every naming", () => {
  for (const file of [
    "packages/api-contract/src/desktop-runner.fixtures.json",
    "packages/api-contract/src/desktop-presence-request.fixture.json",
    "apps/desktop/fixtures/activity-contract.json",
    "packages/mcp-kit/src/__fixtures__/registry.json",
    "apps/api/src/lib/deadline.test.ts",
    "apps/web/src/deadline.spec.tsx",
  ]) {
    expect(isExpiryPolicySource(file)).toBe(false);
  }
  for (const file of [
    "packages/api-contract/src/desktop-runner.ts",
    "apps/api/src/lib/fixture-loader.ts",
    "scripts/suppression-waivers.json",
    "bunfig.toml",
  ]) {
    expect(isExpiryPolicySource(file)).toBe(true);
  }
});
test("documentation inventory derives from injected typed owners including none", () => {
  for (const docs of [
    [],
    [doc],
    [doc, { ...doc, dependency: "second-package" }],
  ]) {
    const entries = collectWaivers({
      read: (source) =>
        source === DOC_SOURCE_FILE ? JSON.stringify(docs) : '{"waivers":[]}',
      docs,
      audit: [],
      bunfigs: [],
      releaseAgeSources: {},
    });
    expect(entries.map(({ id }) => id).toSorted()).toEqual(
      docs.map(({ dependency }) => dependency).toSorted(),
    );
  }
});
test("adjacent literal skipped tests declare twenty samples and lapse at expiry", () => {
  const quarantineSources = {
    "packages/example/src/a.test.ts":
      'import { test } from "bun:test";\n// test-quarantine-expires: 2026-10-05T00:00:00.000Z\ntest.skip("a case", () => {});\nconst fixture = "test-quarantine-expires: 2026-10-06";',
  };
  const entries = readTestQuarantines(quarantineSources);
  expect(entries).toHaveLength(1);
  expect(entries.at(0)?.probe).toEqual({
    command: [
      "bun",
      "--cwd=packages/example",
      "run",
      "test",
      "--",
      "src/a.test.ts",
      "-t",
      "a case",
    ],
    attempts: 20,
  });
  expect(dueWaivers(entries, new Date("2026-10-05T00:00:00.000Z"), 0)).toEqual(
    entries,
  );
  expect(() =>
    readTestQuarantines({
      "a.test.ts":
        '// test-quarantine-expires: 2026-10-05\ntest("case", () => {});',
    }),
  ).toThrow("Unowned dated test quarantine marker");
  expect(() =>
    readTestQuarantines({
      "a.test.ts":
        '// test-quarantine-expires: 2026-02-30\ntest.skip("case", () => {});',
    }),
  ).toThrow("Invalid dated waiver expiry");
});

test("quarantine inventory is not derailed by template and regex syntax", () => {
  const contents = [
    ["const interpolated = `value $", "{x} suffix`;"].join(""),
    "const backticks = /``/u;",
    "// test-quarantine-expires: 2026-10-05",
    'test.skip("still inventoried", () => {});',
  ].join("\n");

  expect(
    readTestQuarantines({ "a.test.ts": contents }).map(({ id }) => id),
  ).toEqual(["still inventoried"]);
});

test("marker text in templates and strings is ignored", () => {
  const contents = [
    [
      "const interpolated = `value $",
      "{x} // test-quarantine-expires: 2026-10-05`;",
    ].join(""),
    'const quoted = "// test-quarantine-expires: 2026-10-06";',
  ].join("\n");

  expect(readTestQuarantines({ "a.test.ts": contents })).toEqual([]);
});

test("literal metacharacters are escaped and duplicate test identities fail closed", () => {
  const contents =
    '// test-quarantine-expires: 2026-10-05T00:00:00.000Z\ntest.skip("case [x] (a)?", () => {});';
  const entries = readTestQuarantines({ "a.test.ts": contents });
  expect(entries.at(0)?.probe.command.at(-1)).toBe("case \\[x\\] \\(a\\)\\?");
  expect(() =>
    collectWaivers({
      read,
      docs: [],
      audit: [],
      bunfigs: [],
      releaseAgeSources: {},
      quarantineSources: { "a.test.ts": `${contents}\n${contents}` },
    }),
  ).toThrow("Duplicate dated waiver identity");
});

const exceptionInventory = (contents: string) =>
  collectWaivers({
    read,
    docs: [],
    audit: [],
    bunfigs: [],
    releaseAgeSources: { "docker-compose.yml": contents },
  }).filter(({ kind }) => kind === "release-age-exception");

test("all waiver kinds retain their keys when unrelated lines shift their locators", async () => {
  const idOnly: Readonly<Record<string, string>> = {
    "scripts/guard-rollouts/fixture-guard.json": '{"id":"fixture-guard"}',
    "apps/web/e2e/core/exceptions/fixture-gaps.json": '{"id":"fixture-gaps"}',
  };
  const quarantined =
    '// test-quarantine-expires: 2026-10-05\ntest.skip("case", () => {});';
  const entriesAt = (prefix: string) =>
    collectWaivers({
      read: (file) => prefix + (idOnly[file] ?? read(file)),
      docs: [doc],
      audit: [{ id: "GHSA-test", package: "pkg", expiresOn: "2026-10-03" }],
      bunfigs: ["bunfig.toml"],
      releaseAgeSources: {
        "docker-compose.yml": `${prefix}command: bun install --minimum-release-age 0\n# release-age-quarantine-exception: 2026-10-05T01:00:00.000Z`,
      },
      quarantineSources: {
        "a.test.ts": `${prefix}${quarantined}`,
      },
      guardRollouts: [
        {
          id: "fixture-guard",
          type: "changed-lines",
          expiresAt: "2026-10-20T00:00:00.000Z",
          check: ["bun", "scripts/check-fixture.ts"],
        },
      ],
      flakyTestQuarantines: [flaky],
      pendingContractMigrations: [
        { name: "pending-contract", expiresAt: "2026-10-01" },
      ],
      journeyExceptions: [
        { id: "fixture-gaps", expiresAt: "2026-10-01T00:00:00.000Z" },
      ],
    });
  const original = entriesAt("");
  expect(Object.keys(RECHECK_INSTRUCTIONS).toSorted()).toEqual(
    original.map(({ kind }) => kind).toSorted(),
  );
  await assertProperty(
    "all waiver kinds retain their keys when unrelated lines shift their locators",
    fc.property(fc.integer({ min: 1, max: 30 }), (lines) => {
      const shifted = entriesAt("\n".repeat(lines));
      expect(shifted.map(waiverKey)).toEqual(original.map(waiverKey));
      expect(shifted.map(({ line }) => line)).toEqual(
        original.map(({ line }) => line + lines),
      );
    }),
    { seed: 261_020, numRuns: 40 },
  );
});

test("exception identity survives sibling removal and rejects ambiguous covered commands", () => {
  const marker = "# release-age-quarantine-exception: 2026-10-05T01:00:00.000Z";
  const first = `command: bun install --minimum-release-age 0\n${marker}`;
  const second = `command: bun install --production --minimum-release-age 0\n${marker}`;
  const before = exceptionInventory(`${first}\n${second}`);
  const after = exceptionInventory(second);
  const retained = before.find(({ id }) => id === after.at(0)?.id);
  expect(retained).toBeDefined();
  if (!retained || !after.at(0)) {
    throw new TypeError("Retained exception fixture missing");
  }
  expect(after.map(waiverKey)).toEqual([waiverKey(retained)]);
  expect(
    exceptionInventory(`${second}\n${first}`).map(waiverKey).toSorted(),
  ).toEqual(before.map(waiverKey).toSorted());
  expect(() => exceptionInventory(`${first}\n${first}`)).toThrow(
    "Duplicate dated waiver identity",
  );
  expect(() =>
    exceptionInventory(
      `${first}\n${first.replace("2026-10-05", "2026-10-06")}`,
    ),
  ).toThrow("Duplicate dated waiver identity");
  expect(() => exceptionInventory(marker)).toThrow(
    "Release-age exception has no covered zero-age command",
  );
});

// The workflow scans every git-tracked file; this CLI fixture checks that its
// supplied file list is authoritative while registered catalogs still load.
test("check consumes only supplied tracked files under the offline preload", () => {
  const repoRoot = path.resolve(import.meta.dir, "..");
  const directory = mkdtempSync(path.join(tmpdir(), "dated-waiver-tracked-"));
  const fixtureRoot = path.join(directory, "repo");
  const trackedFiles = path.join(directory, "tracked-files");
  const changedFiles = path.join(directory, "changed-files");
  const baseFiles = path.join(directory, "base-files");
  const relativeWaiverFile = "waivers.json";
  const waiverFile = path.join(fixtureRoot, relativeWaiverFile);
  try {
    mkdirSync(fixtureRoot);
    for (const entry of readdirSync(repoRoot, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === "node_modules") {
        continue;
      }
      symlinkSync(
        path.join(repoRoot, entry.name),
        path.join(fixtureRoot, entry.name),
        entry.isDirectory() ? "junction" : "file",
      );
    }
    writeFileSync(waiverFile, JSON.stringify({ expiresAt: "2026-10-01" }));
    writeFileSync(trackedFiles, "bunfig.toml\0");
    writeFileSync(changedFiles, "apps/web/src/unrelated.ts\0");
    writeFileSync(baseFiles, "{}");

    const command = [
      "bun",
      "--preload",
      "./scripts/offline-network-preload.ts",
      "scripts/dated-waivers.ts",
      "--check",
      "--root",
      fixtureRoot,
      "--tracked-files",
      trackedFiles,
      "--changed-files",
      changedFiles,
      "--base-files",
      baseFiles,
    ];
    const checked = Bun.spawnSync(command, { cwd: repoRoot });
    expect(checked.stderr.toString()).toBe("");
    expect(checked.exitCode).toBe(0);

    writeFileSync(trackedFiles, `bunfig.toml\0${relativeWaiverFile}\0`);
    const included = Bun.spawnSync(command, { cwd: repoRoot });
    expect(included.exitCode).not.toBe(0);
    expect(included.stderr.toString()).toContain(
      `Unregistered dated waiver owners: ${relativeWaiverFile}`,
    );
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("check requires an explicit tracked-files input", () => {
  const checked = Bun.spawnSync(
    [
      "bun",
      "--preload",
      "./scripts/offline-network-preload.ts",
      "scripts/dated-waivers.ts",
      "--check",
    ],
    {
      cwd: path.resolve(import.meta.dir, ".."),
    },
  );
  expect(checked.exitCode).not.toBe(0);
  expect(checked.stderr.toString()).toContain(
    "--check requires --tracked-files <NUL-separated-file>",
  );
});

test("tracked-files input rejects absolute and parent paths", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "dated-waiver-invalid-"));
  try {
    for (const invalid of ["/absolute.ts", "scripts/../outside.ts"]) {
      const trackedFiles = path.join(directory, "tracked-files");
      writeFileSync(trackedFiles, `${invalid}\0`);
      const checked = Bun.spawnSync(
        [
          "bun",
          "--preload",
          "./scripts/offline-network-preload.ts",
          "scripts/dated-waivers.ts",
          "--check",
          "--tracked-files",
          trackedFiles,
        ],
        { cwd: path.resolve(import.meta.dir, "..") },
      );
      expect(checked.exitCode).not.toBe(0);
      expect(checked.stderr.toString()).toContain(
        `Invalid tracked-file path: ${invalid}`,
      );
    }
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("changed-lines guard rollouts enter the dated inventory with a full-scope probe", () => {
  const entries = collectWaivers({
    read: (file) =>
      file === "scripts/guard-rollouts/fixture-guard.json"
        ? '{"id":"fixture-guard"}'
        : read(file),
    docs: [],
    audit: [],
    bunfigs: [],
    releaseAgeSources: {},
    guardRollouts: [
      {
        id: "fixture-guard",
        type: "changed-lines",
        expiresAt: "2026-10-20T00:00:00.000Z",
        check: ["bun", "scripts/check-fixture.ts"],
      },
      {
        id: "full-guard",
        type: "full",
        check: ["bun", "scripts/check-full.ts"],
      },
      {
        id: "autofix-guard",
        type: "autofix",
        generator: "fixture-fix",
        check: ["bun", "scripts/check-autofix.ts"],
      },
    ],
  }).filter(({ kind }) => kind === "guard-rollout");
  expect(entries).toHaveLength(1);
  expect(entries.at(0)?.probe).toEqual({
    command: [
      "env",
      "STELLA_GUARD_SCOPE=fixture-guard",
      "bun",
      "scripts/check-fixture.ts",
    ],
    attempts: 1,
  });
  expect(
    expiredWaiverFailures(entries, new Date("2026-10-19T23:59:59.999Z")),
  ).toEqual([]);
  expect(
    expiredWaiverFailures(entries, new Date("2026-10-20T00:00:00.000Z")),
  ).toEqual([
    "scripts/guard-rollouts/fixture-guard.json:1 dated waiver expired: fixture-guard",
  ]);
});

test("dependency acceptance expiry warns on main and refuses only an edited entry", () => {
  const entries = inventory().filter(({ kind }) => kind === "dependency-audit");
  const now = new Date("2026-10-07T00:00:00Z");
  expect(entries.length).toBeGreaterThan(0);
  for (const changes of [undefined, new Set<string>(), new Set(["bun.lock"])]) {
    expect(expiredWaiverFailures(entries, now, changes)).toEqual([]);
    expect(dueWaiverWarnings(entries, now, changes)).toHaveLength(
      entries.length,
    );
  }
  expect(
    expiredWaiverFailures(entries, now, new Set(entries.map(waiverKey))),
  ).toHaveLength(entries.length);
  expect(
    dueWaiverWarnings(entries, now, new Set(entries.map(waiverKey))),
  ).toEqual([]);
});

type EntryFixtureOptions = {
  expiresAt: string;
  edited: boolean;
  sibling: boolean;
};
type EntryFixture = {
  source: string;
  id: string;
  render: (options: EntryFixtureOptions) => string;
};

const entryFixtures = {
  "no-llms-txt": {
    kind: "no-llms-txt",
    source: DOC_SOURCE_FILE,
    id: doc.dependency,
    render: ({ expiresAt, edited, sibling }) => {
      const entry = {
        ...doc,
        expiresAt,
        explanation: edited
          ? "https://example.com/llms.txt still returns 404"
          : doc.explanation,
      };
      return `export const DOC_SOURCES = {};\nexport const DOC_SOURCE_EXCLUSIONS = ${JSON.stringify([entry, ...(sibling ? [{ ...entry, dependency: "new-documentation-package", expiresAt: "2026-10-20T00:00:00.000Z" }] : [])])};`;
    },
  },
  "release-age-exclusion": {
    kind: "release-age-exclusion",
    source: "bunfig.toml",
    id: "old-package",
    render: ({ expiresAt, edited, sibling }) =>
      `[install]\nminimumReleaseAgeExcludes = [\n"old-package", # quarantine-expires: ${edited ? "2026-10-02T00:00:00.000Z" : expiresAt}\n${sibling ? '"new-package", # quarantine-expires: 2026-10-20T00:00:00.000Z\n' : ""}]\n`,
  },
  "release-age-exception": {
    kind: "release-age-exception",
    source: "docker-compose.yml",
    id: "command: bun install --minimum-release-age 0",
    render: ({ expiresAt, edited, sibling }) =>
      `command: bun install --minimum-release-age 0\n# release-age-quarantine-exception: ${edited ? "2026-10-02T00:00:00.000Z" : expiresAt}\n${sibling ? "command: bun install --production --minimum-release-age 0\n# release-age-quarantine-exception: 2026-10-20T00:00:00.000Z\n" : ""}`,
  },
  "dependency-audit": {
    kind: "dependency-audit",
    source: "scripts/dependency-audit-baseline.json",
    id: "GHSA-original",
    render: ({ expiresAt, edited, sibling }) => {
      const entry = {
        id: "GHSA-original",
        package: edited ? "edited-package" : "original-package",
        expiresOn: expiresAt,
      };
      return JSON.stringify({
        accepted: [
          entry,
          ...(sibling
            ? [
                {
                  ...entry,
                  id: "GHSA-sibling",
                  expiresOn: "2026-10-20T00:00:00.000Z",
                },
              ]
            : []),
        ],
      });
    },
  },
  "quarantined-test": {
    kind: "quarantined-test",
    source: "packages/example/src/dated.test.ts",
    id: "old case",
    render: ({ expiresAt, edited, sibling }) =>
      // The body reads a recursive top-level function: resolving it must not
      // loop or refuse.
      `function depth(n) { return n <= 0 ? 0 : depth(n - 1); }\n// test-quarantine-expires: ${expiresAt}\ntest.skip("old case", () => { expect(depth(1) + ${edited ? "2" : "1"}).toBe(1); });\n${sibling ? '// test-quarantine-expires: 2026-10-20T00:00:00.000Z\ntest.skip("new case", () => {});\n' : ""}`,
  },
  "guard-rollout": {
    kind: "guard-rollout",
    source: "scripts/guard-rollouts/fixture-guard.json",
    id: "fixture-guard",
    // One rollout per file: the unrelated change is a reformat of that file.
    render: ({ expiresAt, edited, sibling }) =>
      `${JSON.stringify(
        {
          id: "fixture-guard",
          type: "changed-lines",
          expiresAt,
          check: [
            "bun",
            edited ? "scripts/check-edited.ts" : "scripts/check-original.ts",
          ],
        },
        null,
        sibling ? 4 : 2,
      )}\n`,
  },
  "flaky-test-quarantine": {
    kind: "flaky-test-quarantine",
    source: FLAKY_TEST_QUARANTINE_FILE,
    id: flaky.id,
    render: ({ expiresAt, edited, sibling }) => {
      const entry = {
        ...flaky,
        expires: expiresAt.slice(0, 10),
        owner: edited ? "another-owner" : flaky.owner,
      };
      return serializeRegistry({
        entries: [
          entry,
          ...(sibling
            ? [
                {
                  ...entry,
                  id: "packages/example/src/b.test.ts::group > new case",
                  expires: "2026-10-20",
                },
              ]
            : []),
        ],
      });
    },
  },
  "suppression-waiver": {
    kind: "suppression-waiver",
    source: "scripts/suppression-waivers.json",
    id: "SW-0001",
    render: ({ expiresAt, edited, sibling }) => {
      const entry = {
        id: "SW-0001",
        kind: "temporary",
        rule: "test/test",
        file: "example.ts",
        symbol: "example",
        count: 1,
        reason: edited ? "Changed invariant" : "Fixture invariant",
        evidence: "example.test.ts",
        expires: expiresAt.slice(0, 10),
      };
      return JSON.stringify({
        waivers: [
          entry,
          ...(sibling
            ? [{ ...entry, id: "SW-0002", expires: "2026-10-20" }]
            : []),
        ],
      });
    },
  },
  "journey-exception": {
    kind: "journey-exception",
    source: "apps/web/e2e/core/exceptions/fixture-gaps.json",
    id: "fixture-gaps",
    // One exception per file: the unrelated change is a reformat of that file.
    render: ({ expiresAt, edited, sibling }) =>
      `${JSON.stringify(
        {
          id: "fixture-gaps",
          owner: "owner",
          reason: edited ? "changed" : "original",
          expiresAt,
          covers: ["area:money"],
        },
        null,
        sibling ? 4 : 2,
      )}\n`,
  },
  "pending-contract-migration": {
    kind: "pending-contract-migration",
    source: PENDING_CONTRACT_MIGRATIONS_SOURCE,
    id: "old-contract",
    render: ({ expiresAt, edited, sibling }) => {
      const entry = {
        name: "old-contract",
        expiresAt: expiresAt.slice(0, 10),
        relations: [edited ? "changed_relation" : "original_relation"],
      };
      return `export const PENDING_CONTRACT_MIGRATIONS = ${JSON.stringify([entry, ...(sibling ? [{ ...entry, name: "new-contract", expiresAt: "2026-10-20" }] : [])])};`;
    },
  },
} satisfies { [Kind in ProbeKind]: EntryFixture & { kind: Kind } };

const entryAt = (
  fixture: EntryFixture & { kind: ProbeKind },
  expiresAt = "2026-10-01T00:00:00.000Z",
) =>
  ({
    source: fixture.source,
    line: 1,
    id: fixture.id,
    kind: fixture.kind,
    expiresAt,
    probe: { command: ["fixture-probe"], attempts: 20 },
  }) satisfies DatedWaiver;

const matrixNow = new Date("2026-10-10T00:00:00.000Z");
const originalOptions = {
  expiresAt: "2026-10-01T00:00:00.000Z",
  edited: false,
  sibling: false,
};

test("entry expiry coverage includes every registered waiver kind", () => {
  expect(Object.keys(RECHECK_INSTRUCTIONS).toSorted()).toEqual(
    Object.values(entryFixtures)
      .map(({ kind }) => kind)
      .toSorted(),
  );
});

for (const fixture of Object.values(entryFixtures)) {
  test(`${fixture.kind}: default-branch expiry stays with its existing enforcement owner`, () => {
    const entry = entryAt(fixture);
    const failures = expiredWaiverFailures([entry], matrixNow);
    switch (fixture.kind) {
      case "release-age-exclusion":
      case "flaky-test-quarantine":
      case "dependency-audit":
        expect(failures).toEqual([]);
        expect([
          ...dueWaiverWarnings([entry], matrixNow),
          ...expiredWaiverAnnotations([entry], matrixNow),
        ]).toHaveLength(1);
        break;
      case "no-llms-txt":
      case "release-age-exception":
      case "quarantined-test":
      case "guard-rollout":
      case "suppression-waiver":
      case "pending-contract-migration":
      case "journey-exception":
        expect(failures).toEqual([
          `${entry.source}:1 dated waiver expired: ${entry.id}`,
        ]);
        break;
      default:
        fixture satisfies never;
    }
  });

  test(`${fixture.kind}: adding a sibling to an expired entry's file passes with a warning`, () => {
    const entry = entryAt(fixture);
    const base = fixture.render(originalOptions);
    const head = `\n\n${fixture.render({ ...originalOptions, sibling: true })}`;
    expect(head).not.toBe(base);
    const changed = changedWaiverKeys({
      entries: [entry],
      changedFiles: new Set([fixture.source]),
      read: () => head,
      baseSources: { [fixture.source]: base },
    });
    expect(changed.has(waiverKey(entry))).toBe(false);
    expect(expiredWaiverFailures([entry], matrixNow, changed)).toEqual([]);
    const warnings = [
      ...dueWaiverWarnings([entry], matrixNow, changed),
      ...expiredWaiverAnnotations([entry], matrixNow, changed),
    ];
    expect(warnings).toHaveLength(1);
    expect(warnings.at(0)).toContain(entry.id);
  });

  test(`${fixture.kind}: editing an expired entry without renewing it fails`, () => {
    const entry = entryAt(fixture);
    const base = fixture.render(originalOptions);
    const head = fixture.render({ ...originalOptions, edited: true });
    expect(head).not.toBe(base);
    const changed = changedWaiverKeys({
      entries: [entry],
      changedFiles: new Set([fixture.source]),
      read: () => head,
      baseSources: { [fixture.source]: base },
    });
    expect(changed.has(waiverKey(entry))).toBe(true);
    expect(expiredWaiverFailures([entry], matrixNow, changed)).toEqual([
      `${entry.source}:1 dated waiver expired: ${entry.id}`,
    ]);
  });

  test(`${fixture.kind}: a new expired entry fails and a future renewal passes`, () => {
    const expired = entryAt(fixture);
    const source = fixture.render(originalOptions);
    const added = changedWaiverKeys({
      entries: [expired],
      changedFiles: new Set([fixture.source]),
      read: () => source,
      baseSources: {},
    });
    expect(added.has(waiverKey(expired))).toBe(true);
    expect(expiredWaiverFailures([expired], matrixNow, added)).toHaveLength(1);
    let otherIdentity = `${fixture.id}-other`;
    if (fixture.kind === "release-age-exception") {
      otherIdentity =
        "command: bun install --production --minimum-release-age 0";
    }
    if (fixture.kind === "suppression-waiver") {
      otherIdentity = "SW-0002";
    }
    const existingOwner = source.replace(fixture.id, () => otherIdentity);
    expect(existingOwner).not.toBe(source);
    const inserted = changedWaiverKeys({
      entries: [expired],
      changedFiles: new Set([fixture.source]),
      read: () => source,
      baseSources: { [fixture.source]: existingOwner },
    });
    expect(inserted.has(waiverKey(expired))).toBe(true);
    expect(expiredWaiverFailures([expired], matrixNow, inserted)).toHaveLength(
      1,
    );
    const expiresAt = "2026-10-20T00:00:00.000Z";
    const renewed = entryAt(fixture, expiresAt);
    const changed = changedWaiverKeys({
      entries: [renewed],
      changedFiles: new Set([fixture.source]),
      read: () => fixture.render({ ...originalOptions, expiresAt }),
      baseSources: { [fixture.source]: source },
    });
    expect(changed.has(waiverKey(renewed))).toBe(true);
    expect(expiredWaiverFailures([renewed], matrixNow, changed)).toEqual([]);
  });
}

test("mapped documentation entries follow shared fields without inheriting sibling edits", () => {
  const fixture = entryFixtures["no-llms-txt"];
  const entry = entryAt(fixture);
  const render = ({
    explanation,
    sibling,
  }: {
    explanation: string;
    sibling: boolean;
  }) => `
    export const DOC_SOURCES = {};
    const dependency = "unrelated top-level";
    const CHECKED_AT = "2026-09-01T00:00:00.000Z";
    const EXPIRES_AT = "2026-10-01T00:00:00.000Z";
    const EXPLANATION = ${JSON.stringify(explanation)};
    export const DOC_SOURCE_EXCLUSIONS = ${JSON.stringify([entry.id, ...(sibling ? ["sibling-package"] : [])])}.map(dependency => ({
      dependency,
      reason: "no-llms-txt",
      explanation: EXPLANATION,
      checkedAt: CHECKED_AT,
      expiresAt: EXPIRES_AT,
    }));
  `;
  const explanation = "https://example.com/llms.txt returns 404";
  const base = render({ explanation, sibling: false });
  const scopeFor = (head: string) =>
    changedWaiverKeys({
      entries: [entry],
      changedFiles: new Set([fixture.source]),
      read: () => head,
      baseSources: { [fixture.source]: base },
    });
  const sibling = render({ explanation, sibling: true });
  expect(sibling).not.toBe(base);
  expect(scopeFor(sibling).has(waiverKey(entry))).toBe(false);
  const unrelated = base.replace("unrelated top-level", "changed top-level");
  expect(unrelated).not.toBe(base);
  expect(scopeFor(unrelated).has(waiverKey(entry))).toBe(false);
  const edited = render({
    explanation: "https://example.com/llms.txt still returns 404",
    sibling: false,
  });
  expect(edited).not.toBe(base);
  const changed = scopeFor(edited);
  expect(changed.has(waiverKey(entry))).toBe(true);
  expect(expiredWaiverFailures([entry], matrixNow, changed)).toHaveLength(1);
});

test("base materialization preserves owner blobs, distinguishes new files, and fails on unreadable history", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "waiver-base-"));
  try {
    const git = (...args: string[]) => {
      const result = Bun.spawnSync(["git", ...args], { cwd: directory });
      expect(result.exitCode).toBe(0);
      return result.stdout.toString().trim();
    };
    git("init", "--quiet", "--initial-branch=main");
    git("config", "user.email", "ci@example.invalid");
    git("config", "user.name", "CI");
    writeFileSync(path.join(directory, "readme.md"), "fixture\n");
    git("add", ".");
    git("commit", "-qm", "initial");
    const before = git("rev-parse", "HEAD");
    // Only a file that holds a waiver now is read from the base, so take one
    // from the inventory: any single registry may be empty.
    const source =
      loadWaivers([]).at(0)?.source ?? panic("The waiver inventory is empty");
    const owner = path.join(directory, source);
    mkdirSync(path.dirname(owner), { recursive: true });
    const blob = "the owner as the base holds it\n";
    writeFileSync(owner, blob);
    git("add", ".");
    git("commit", "-qm", "owner");
    const withOwner = git("rev-parse", "HEAD");
    const tracked = path.join(directory, "tracked");
    const changed = path.join(directory, "changed");
    const output = path.join(directory, "base.json");
    writeFileSync(tracked, `${source}\0`);
    writeFileSync(changed, `${source}\0`);
    const materialize = (base: string) =>
      Bun.spawnSync(
        [
          "bun",
          path.join(import.meta.dir, "dated-waiver-base.ts"),
          base,
          tracked,
          changed,
          output,
        ],
        {
          cwd: directory,
        },
      );
    expect(materialize(withOwner).exitCode).toBe(0);
    expect(JSON.parse(readFileSync(output, "utf-8"))).toEqual({
      [source]: blob,
    });
    for (const base of [before, ""]) {
      expect(materialize(base).exitCode).toBe(0);
      expect(JSON.parse(readFileSync(output, "utf-8"))).toEqual({});
    }
    rmSync(output);
    const invalid = materialize("missing-ref");
    expect(invalid.exitCode).not.toBe(0);
    expect(invalid.stderr.toString()).toContain(
      "Cannot read dated waiver base",
    );
    expect(existsSync(output)).toBe(false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
