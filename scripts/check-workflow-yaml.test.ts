import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { rejectionOf } from "@stll/property-testing/rejection";

import {
  actionlintWorkflowSource,
  ARTIFACT_DOWNLOAD_EXCEPTION_REASON,
  ARTIFACT_DOWNLOAD_EXCEPTIONS,
  checkWorkflowYaml,
  parseWorkflowYaml,
  validateActionMetadata,
  validateArtifactDownloadExceptions,
  validateArtifactDownloads,
  validateLocalActionReferences,
  validateLocalActionsAfterCheckout,
  validateNoRubyProcessSpawns,
  validateNoRubyShell,
  validateWorkflowJobTimeouts,
  validateWorkflowSize,
  WORKFLOW_SIZE_LIMIT_BYTES,
} from "./check-workflow-yaml";

const ROOT = path.resolve(import.meta.dirname, "..");
const FIXTURES = path.join(import.meta.dirname, "__fixtures__/workflow-yaml");

const runIosCertificateImport = (keychains: string[], listStatus = 0) => {
  const workflow = readFileSync(
    path.join(ROOT, ".github/workflows/release-mobile-ios.yml"),
    "utf-8",
  );
  const script =
    /- name: Import the distribution certificate[\s\S]*? {8}run: \|\n((?: {10}[^\n]*\n)+)/u.exec(
      workflow,
    )?.[1];
  if (!script) {
    throw new Error("iOS certificate import step is missing");
  }
  const root = mkdtempSync(path.join(tmpdir(), "ios-signing-"));
  const githubEnv = path.join(root, "github-env");
  try {
    const result = Bun.spawnSync(
      [
        "/bin/bash",
        "-c",
        String.raw`
security() {
  case "$*" in
    "list-keychains -d user")
      printf '%s\n' "$EXISTING_KEYCHAINS"
      return "$LIST_STATUS"
      ;;
    "list-keychains -d user -s "*)
      shift 4
      printf '%s\0' "$@"
      ;;
  esac
}
openssl() { printf '%s\n' 'test-password'; }
` + script.replace(/^ {10}/gmu, ""),
      ],
      {
        env: {
          ...process.env,
          RUNNER_TEMP: root,
          GITHUB_ENV: githubEnv,
          CERTIFICATE_BASE64:
            Buffer.from("test-certificate").toString("base64"),
          CERTIFICATE_PASSWORD: "test-password",
          EXISTING_KEYCHAINS: keychains
            .map((keychain) => `    "${keychain}"`)
            .join("\n"),
          LIST_STATUS: String(listStatus),
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    return {
      exitCode: result.exitCode,
      stderr: result.stderr.toString(),
      keychains: result.stdout.toString().split("\0").filter(Boolean),
      published: existsSync(githubEnv) ? readFileSync(githubEnv, "utf-8") : "",
      signingKeychain: path.join(root, "release-signing.keychain-db"),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

test("iOS signing preserves each existing keychain path as one argument", () => {
  for (const keychains of [
    [],
    ["fixtures/keychains/login.keychain-db"],
    [
      "fixtures/Build Agent/team signing.keychain-db",
      "fixtures/keychains/System.keychain",
    ],
    ["fixtures/keychains/signing [one]*.keychain-db"],
  ]) {
    const result = runIosCertificateImport(keychains);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.keychains).toEqual([result.signingKeychain, ...keychains]);
    expect(result.published).toBe(
      `MOBILE_SIGNING_KEYCHAIN=${result.signingKeychain}\n`,
    );
  }
});

test("iOS signing stops when the existing keychain list cannot be read", () => {
  const result = runIosCertificateImport(["/partial/login.keychain-db"], 17);
  expect(result.exitCode).toBe(17);
  expect(result.keychains).toEqual([]);
  expect(result.published).toBe("");
});

test("archive action lint rewrites are one-to-one and preserve workflow semantics", () => {
  const source = `jobs:
  check:
    steps:
      - uses: $/.github/actions/ci-install # archive action
        with:
          flags: '["--frozen-lockfile","--ignore-scripts"]'
      - uses: '$/.github/actions/ci-install'
      - run: echo '$/.github/actions/ci-install'
`;
  const normalized = actionlintWorkflowSource({
    source,
    root: ROOT,
    file: "fixture.yml",
  });
  expect(normalized).toBe(
    source.replace("uses: $/", "uses: ./").replace("uses: '$/", "uses: './"),
  );
  expect(source.match(/uses: ['"]?\$\//gu)).toHaveLength(2);
  expect(normalized.match(/uses: ['"]?\.\//gu)).toHaveLength(2);
  expect(normalized).toContain("run: echo '$/.github/actions/ci-install'");
});

test("archive normalization preserves shared step aliases and repeated references", () => {
  const source = `jobs:
  first:
    steps: &shared
      - uses: $/.github/actions/ci-install
        with:
          flags: '["--frozen-lockfile"]'
  second:
    steps: *shared
  third:
    steps:
      - uses: $/.github/actions/ci-install
`;
  const normalized = actionlintWorkflowSource({
    source,
    root: ROOT,
    file: "fixture.yml",
  });
  expect(normalized).toBe(source.replaceAll("uses: $/", "uses: ./"));
  const expected = Bun.YAML.parse(source.replaceAll("uses: $/", "uses: ./"));
  expect(Bun.YAML.parse(normalized)).toEqual(expected);
});

test("archive normalization never rewrites text inside a script body", () => {
  const source = `jobs:
  check:
    steps:
      - uses: $/.github/actions/ci-install
      - run: |
          uses: $/.github/actions/ci-install
`;
  expect(() =>
    actionlintWorkflowSource({ source, root: ROOT, file: "fixture.yml" }),
  ).toThrow("normalization must be one-to-one");
});

test("archive normalization preserves scalar spelling, indentation and line endings", () => {
  for (const quote of ["", "'", '"']) {
    for (const newline of ["\n", "\r\n"]) {
      const source = [
        "jobs:",
        "  check:",
        "    steps:",
        `      - uses: ${quote}$/.github/actions/ci-install${quote} # archive`,
        "      - name: padding",
        `        run: echo ${" ".repeat(10_000)}safe`,
        "",
      ].join(newline);
      expect(
        actionlintWorkflowSource({ source, root: ROOT, file: "fixture.yml" }),
      ).toBe(
        source.replace(
          "$/.github/actions/ci-install",
          "./.github/actions/ci-install",
        ),
      );
    }
  }
});

test("missing archive targets fail both the workflow guard and lint normalization", () => {
  const source =
    "jobs:\n  check:\n    steps:\n      - uses: $/.github/actions/absent-archive-target\n";
  expect(() =>
    validateLocalActionReferences({
      value: Bun.YAML.parse(source),
      root: ROOT,
      file: "fixture.yml",
    }),
  ).toThrow("must have exactly one metadata file");
  expect(() =>
    actionlintWorkflowSource({
      source,
      root: ROOT,
      file: "fixture.yml",
    }),
  ).toThrow("must have exactly one metadata file");
});

test("archive normalization rejects ambiguous source rewrites and escaping targets", () => {
  const flow =
    "jobs: {check: {steps: [{uses: '$/.github/actions/ci-install'}]}}";
  expect(() =>
    actionlintWorkflowSource({ source: flow, root: ROOT, file: "fixture.yml" }),
  ).toThrow("normalization must be one-to-one");
  const escaping = "jobs:\n  check:\n    steps:\n      - uses: $/../outside\n";
  expect(() =>
    actionlintWorkflowSource({
      source: escaping,
      root: ROOT,
      file: "fixture.yml",
    }),
  ).toThrow("invalid local action");
});

describe("workflow YAML validation", () => {
  test("every repository workflow and action is valid", async () => {
    await checkWorkflowYaml(ROOT);
  });

  test("a workflow over the size limit is rejected with its byte count", () => {
    expect(() =>
      validateWorkflowSize(WORKFLOW_SIZE_LIMIT_BYTES, "ci.yml"),
    ).not.toThrow();
    expect(() =>
      validateWorkflowSize(WORKFLOW_SIZE_LIMIT_BYTES + 1, "ci.yml"),
    ).toThrow(
      `ci.yml: ${WORKFLOW_SIZE_LIMIT_BYTES + 1} bytes exceeds the ${WORKFLOW_SIZE_LIMIT_BYTES}-byte workflow size limit`,
    );
  });

  test("Ruby workflow shells and script process spawns are rejected", async () => {
    expect(() =>
      validateNoRubyShell(
        { jobs: { check: { steps: [{ shell: "ruby {0}", run: "puts 1" }] } } },
        "workflow.yml",
      ),
    ).toThrow("workflow.yml: Ruby workflow shells are not allowed");
    for (const shell of [
      "/usr/bin/ruby {0}",
      "/usr/bin/env ruby {0}",
      "env ruby3.3 -w {0}",
    ]) {
      expect(() =>
        validateNoRubyShell(
          { steps: [{ shell, run: "puts 1" }] },
          "workflow.yml",
        ),
      ).toThrow("workflow.yml: Ruby workflow shells are not allowed");
    }
    expect(() =>
      validateNoRubyShell(
        { steps: [{ shell: "bash {0}", run: "true" }] },
        "workflow.yml",
      ),
    ).not.toThrow();

    const root = mkdtempSync(path.join(tmpdir(), "workflow-ruby-spawn-"));
    try {
      mkdirSync(path.join(root, "scripts"));
      const runtime = "ruby";
      writeFileSync(
        path.join(root, "scripts/check.ts"),
        `Bun.spawnSync(["${runtime}", "-e", "puts 1"]);\n`,
      );
      const rejection = await rejectionOf(validateNoRubyProcessSpawns(root));
      expect(rejection instanceof Error ? rejection.message : "").toContain(
        "spawning Ruby from scripts is not allowed",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("malformed workflow YAML reports its file", async () => {
    const file = path.join(FIXTURES, "malformed-workflow.yml");
    expect(await rejectionOf(parseWorkflowYaml(file))).toHaveProperty(
      "message",
      `${file}: invalid YAML`,
    );
  });

  test("a step-running job without a timeout names the workflow, job, and rule", async () => {
    const file = path.join(FIXTURES, "missing-job-timeout.yml");
    const workflow = await parseWorkflowYaml(file);
    expect(() => validateWorkflowJobTimeouts(workflow, file)).toThrow(
      `${file}: job missing-timeout runs steps and must define timeout-minutes; every step-running workflow job requires a timeout`,
    );
  });

  test("a composite run step without a shell reports its location", async () => {
    const file = path.join(FIXTURES, "broken-action.yml");
    const action = await parseWorkflowYaml(file);
    expect(() => validateActionMetadata(action, file)).toThrow(
      `${file}: runs.steps[0] run and shell must be nonempty strings`,
    );
  });

  test("a composite run step with a whitespace-only shell is rejected", () => {
    const action = {
      name: "setup",
      description: "Fixture composite action",
      runs: { using: "composite", steps: [{ run: "echo ok", shell: " " }] },
    };
    expect(() => validateActionMetadata(action, "action.yml")).toThrow(
      "action.yml: runs.steps[0] run and shell must be nonempty strings",
    );
  });

  test.each([
    { using: "node20", main: "index.js" },
    { using: "node24", main: "index.js" },
    { using: "docker", image: "Dockerfile" },
  ])("a $using action does not require composite steps", (runs) => {
    expect(() =>
      validateActionMetadata(
        { name: "setup", description: "Fixture action", runs },
        "action.yml",
      ),
    ).not.toThrow();
  });

  test.each(
    [null, undefined, false, 42, [], {}, "", " "].map((run) => ({ run })),
  )("a composite run value $run is rejected even with a shell", ({ run }) => {
    expect(() =>
      validateActionMetadata(
        {
          name: "setup",
          description: "Fixture composite action",
          runs: { using: "composite", steps: [{ run, shell: "bash" }] },
        },
        "action.yml",
      ),
    ).toThrow(
      "action.yml: runs.steps[0] run and shell must be nonempty strings",
    );
  });

  test("composite run and uses steps retain their distinct requirements", () => {
    expect(() =>
      validateActionMetadata(
        {
          name: "setup",
          description: "Fixture composite action",
          runs: {
            using: "composite",
            steps: [
              { run: "echo ok", shell: "bash" },
              { uses: "actions/checkout@v4" },
            ],
          },
        },
        "action.yml",
      ),
    ).not.toThrow();
  });

  test("workflows with the .yaml extension are parsed", async () => {
    const root = path.join(FIXTURES, "yaml-workflow-root");
    const file = path.join(root, ".github/workflows/broken.yaml");
    expect(await rejectionOf(checkWorkflowYaml(root))).toHaveProperty(
      "message",
      `${file}: invalid YAML`,
    );
  });

  test("a composite action may use action.yaml", async () => {
    await checkWorkflowYaml(path.join(FIXTURES, "yaml-action-root"), []);
  });

  test("every repository step that keeps actions/download-artifact has a typed reason", async () => {
    // The repository check passes with the real list; each entry names a step
    // that still uses the action, so a converted step cannot leave one behind.
    expect(ARTIFACT_DOWNLOAD_EXCEPTIONS.length).toBeGreaterThan(0);
    for (const exception of ARTIFACT_DOWNLOAD_EXCEPTIONS) {
      expect(Object.values(ARTIFACT_DOWNLOAD_EXCEPTION_REASON)).toContain(
        exception.reason,
      );
      expect(exception.detail.trim()).not.toBe("");
    }
    const [first, ...rest] = ARTIFACT_DOWNLOAD_EXCEPTIONS;
    expect(first).toBeDefined();
    const rejection = await rejectionOf(checkWorkflowYaml(ROOT, rest));
    expect(rejection instanceof Error ? rejection.message : "").toBe(
      `${first?.file ?? ""} job ${first?.job ?? ""} step "${first?.step ?? ""}" uses actions/download-artifact; download artifacts of this run with scripts/download-run-artifact.sh, which bounds each attempt and retries a stalled one once (an exception needs a reason in ARTIFACT_DOWNLOAD_EXCEPTIONS in scripts/check-workflow-yaml.ts)`,
    );
  });

  test("a workflow or composite step using actions/download-artifact outside the exceptions names its file and step", () => {
    const workflow = Bun.YAML.parse(`jobs:
  report:
    steps:
      - name: Download reports
        uses: actions/download-artifact@3e5f45b2cfb9172054b4087a40e8e0b5a5461e7c # v8.0.1
        with:
          pattern: report-*
`);
    expect(() =>
      validateArtifactDownloads({
        value: workflow,
        file: ".github/workflows/report.yml",
        exceptions: [],
      }),
    ).toThrow(
      '.github/workflows/report.yml job report step "Download reports" uses actions/download-artifact; download artifacts of this run with scripts/download-run-artifact.sh',
    );
    const action = {
      name: "setup",
      description: "Fixture composite action",
      runs: {
        using: "composite",
        steps: [{ name: "Fetch build", uses: "actions/download-artifact@v8" }],
      },
    };
    expect(() =>
      validateArtifactDownloads({
        value: action,
        file: ".github/actions/setup/action.yml",
        exceptions: [],
      }),
    ).toThrow(
      '.github/actions/setup/action.yml step "Fetch build" uses actions/download-artifact',
    );
    // Steps inside a parallel group are checked like any other step.
    const parallel = {
      jobs: {
        check: {
          steps: [
            {
              parallel: [
                { name: "Inner", uses: "actions/download-artifact@v8" },
              ],
            },
          ],
        },
      },
    };
    expect(() =>
      validateArtifactDownloads({
        value: parallel,
        file: ".github/workflows/parallel.yml",
        exceptions: [],
      }),
    ).toThrow('job check step "Inner" uses actions/download-artifact');
  });

  test("an exception admits exactly its own step and a stale exception is refused", () => {
    const exception = {
      file: ".github/workflows/report.yml",
      job: "report",
      step: "Download reports",
      reason: ARTIFACT_DOWNLOAD_EXCEPTION_REASON.anotherRun,
      detail: "Reads the producing run through run-id.",
    } as const;
    const workflow = {
      jobs: {
        report: {
          steps: [
            { name: "Download reports", uses: "actions/download-artifact@v8" },
          ],
        },
        other: {
          steps: [
            { name: "Download reports", uses: "actions/download-artifact@v8" },
          ],
        },
      },
    };
    expect(() =>
      validateArtifactDownloads({
        value: workflow,
        file: ".github/workflows/report.yml",
        exceptions: [exception],
      }),
    ).toThrow(
      'job other step "Download reports" uses actions/download-artifact',
    );
    const admitted = validateArtifactDownloads({
      value: { jobs: { report: workflow.jobs.report } },
      file: ".github/workflows/report.yml",
      exceptions: [exception],
    });
    expect(() =>
      validateArtifactDownloadExceptions([exception], admitted),
    ).not.toThrow();
    expect(() => validateArtifactDownloadExceptions([exception], [])).toThrow(
      '.github/workflows/report.yml job report step "Download reports" is listed in ARTIFACT_DOWNLOAD_EXCEPTIONS but does not use actions/download-artifact; remove the stale exception',
    );
    // Other actions with a similar name are not artifact downloads.
    expect(
      validateArtifactDownloads({
        value: {
          jobs: {
            report: {
              steps: [{ name: "Upload", uses: "actions/upload-artifact@v7" }],
            },
          },
        },
        file: ".github/workflows/report.yml",
        exceptions: [],
      }),
    ).toEqual([]);
  });

  test("a composite action stored as action.yaml is validated", async () => {
    const root = path.join(FIXTURES, "broken-action-yaml-root");
    const file = path.join(root, ".github/actions/setup/action.yaml");
    expect(await rejectionOf(checkWorkflowYaml(root))).toHaveProperty(
      "message",
      `${file}: runs.steps[0] run and shell must be nonempty strings`,
    );
  });
});

describe("workspace actions run after the checkout that brings them", () => {
  const CHECKOUT = "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1";
  const file = "workflow.yml";
  const job = (steps: Record<string, unknown>[]) => ({
    jobs: { build: { "timeout-minutes": 5, steps } },
  });

  test("a workspace action before any checkout is rejected", () => {
    expect(() =>
      validateLocalActionsAfterCheckout(
        job([{ uses: "./.github/actions/partial-clone-checkout" }]),
        file,
      ),
    ).toThrow(
      `${file}: job build uses ./.github/actions/partial-clone-checkout before checking out the repository there; a workspace action cannot run before the checkout that brings it`,
    );
  });

  test("a root checkout, local or through the shared retry action, makes workspace actions usable", () => {
    for (const uses of [
      CHECKOUT,
      "stella/.github/actions/partial-clone-checkout@c6d66dfa2a5ad1f96a21b819fe456fecdd3d6f6d",
    ]) {
      expect(() =>
        validateLocalActionsAfterCheckout(
          job([{ uses }, { uses: "./.github/actions/ci-install" }]),
          file,
        ),
      ).not.toThrow();
    }
  });

  test("a checkout into a directory reaches only actions under it", () => {
    const steps = [{ uses: CHECKOUT, with: { path: ".workflow-source" } }];
    expect(() =>
      validateLocalActionsAfterCheckout(
        job([...steps, { uses: "./.workflow-source/.github/actions/build" }]),
        file,
      ),
    ).not.toThrow();
    expect(() =>
      validateLocalActionsAfterCheckout(
        job([...steps, { uses: "./.github/actions/build" }]),
        file,
      ),
    ).toThrow("before checking out the repository there");
  });

  test("checkout and action paths compare as the checkout resolves them", () => {
    for (const [destination, uses] of [
      ["source//nested/", "./source/nested/.github/actions/build"],
      ["./source/./nested", "./source/nested/.github/actions/build"],
      ["source/nested", "./source//nested/.github/actions/build"],
      ["./", "./.github/actions/build"],
    ] as const) {
      expect(
        () =>
          validateLocalActionsAfterCheckout(
            job([{ uses: CHECKOUT, with: { path: destination } }, { uses }]),
            file,
          ),
        `${destination} -> ${uses}`,
      ).not.toThrow();
    }
  });

  test("a checkout of another repository does not bring this one's actions", () => {
    expect(() =>
      validateLocalActionsAfterCheckout(
        job([
          { uses: CHECKOUT, with: { repository: "stella/folio" } },
          { uses: "./.github/actions/build" },
        ]),
        file,
      ),
    ).toThrow("before checking out the repository there");
  });
});

describe("iOS release SDK floor guard", () => {
  // App Store Connect ITMS-90725 requires Xcode 27 / iOS 27 SDK starting April 2027.
  const MIN_IOS_RELEASE_XCODE_MAJOR = 27;

  test("release-mobile-ios.yml pins a runner and runtime floor >= required Xcode major", () => {
    const workflow = readFileSync(
      path.join(ROOT, ".github/workflows/release-mobile-ios.yml"),
      "utf-8",
    );
    const runnerMatch = /^\s+runs-on:\s+(xcode|macos)-(\d+)\s*$/mu.exec(
      workflow,
    );
    expect(runnerMatch).not.toBeNull();
    expect(Number(runnerMatch?.[2])).toBeGreaterThanOrEqual(
      MIN_IOS_RELEASE_XCODE_MAJOR,
    );

    const floorMatch = /MIN_XCODE_MAJOR=(\d+)/u.exec(workflow);
    expect(floorMatch).not.toBeNull();
    expect(Number(floorMatch?.[1])).toBeGreaterThanOrEqual(
      MIN_IOS_RELEASE_XCODE_MAJOR,
    );
    expect(workflow).toContain("xcodebuild -version");
    expect(workflow).toContain('"$major" -lt "$MIN_XCODE_MAJOR"');
  });
});
