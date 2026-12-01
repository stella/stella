import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  collectImageReferences,
  compareCiMirrorReferences,
  compareMirrorImages,
  compareProductMirrorReferences,
  composeImageOverrides,
  dockerfileImages,
  inspectMirror,
  isNewPin,
  mirrorFallback,
  mirrorImageReference,
  resolveImageReference,
  waitForNewPin,
} from "./ci-service-images";
import mirrorImages from "./ci-service-images.json" with { type: "json" };

const fixtureRoots: string[] = [];

afterEach(() => {
  for (const root of fixtureRoots.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
});

const fixture = (files: Record<string, string>) => {
  const root = mkdtempSync(path.join(tmpdir(), "ci-service-images-"));
  fixtureRoots.push(root);
  for (const [file, contents] of Object.entries(files)) {
    const destination = path.join(root, file);
    mkdirSync(path.dirname(destination), { recursive: true });
    writeFileSync(destination, contents);
  }
  return root;
};

describe("CI service image discovery", () => {
  test("canonicalizes pinned and unpinned references and excludes existing mirrors", async () => {
    const root = fixture({
      ".github/workflows/ci.yml": `
name: CI
on: push
jobs:
  services:
    runs-on: ubuntu-latest
    services:
      database:
        image: postgres:17@sha256:${"a".repeat(64)}
      cache:
        image: docker.io/library/redis:7
      browser:
        image: mcr.microsoft.com/playwright:v1.55.0-noble
      mirrored:
        image: ghcr.io/example/postgres:17
      public-mirror:
        image: public.ecr.aws/example/redis:7
    steps:
      - run: docker run --rm -p 9000:9000 minio/minio:RELEASE.2025-04-22T22-12-26Z
      - run: docker pull postgres:17
`,
    });

    expect((await collectImageReferences(root)).toSorted()).toEqual([
      "docker.io/library/postgres:17",
      `docker.io/library/postgres:17@sha256:${"a".repeat(64)}`,
      "docker.io/library/redis:7",
      "docker.io/minio/minio:RELEASE.2025-04-22T22-12-26Z",
      "ghcr.io/example/postgres:17",
      "mcr.microsoft.com/playwright:v1.55.0-noble",
    ]);
  });

  test("reports an unpinned reference beside a pinned reference to the same image", async () => {
    const pinned = `ghcr.io/stella/ci-mirror/postgres:17@sha256:${"a".repeat(64)}`;
    const root = fixture({
      ".github/workflows/ci.yml": `
name: CI
on: push
jobs:
  services:
    runs-on: ubuntu-latest
    services:
      pinned:
        image: ${pinned}
      unpinned:
        image: ghcr.io/stella/ci-mirror/postgres:17
`,
    });

    expect((await collectImageReferences(root)).toSorted()).toEqual([
      "ghcr.io/stella/ci-mirror/postgres:17",
      pinned,
    ]);
  });

  test("follows local actions and recursively referenced scripts, compose files and Dockerfiles", async () => {
    const root = fixture({
      ".github/workflows/ci.yml": `
name: CI
on: push
jobs:
  integration:
    runs-on: ubuntu-latest
    steps:
      - uses: ./.github/actions/integration
`,
      ".github/actions/integration/action.yml": `
name: integration
runs:
  using: composite
  steps:
    - shell: bash
      run: bash scripts/start-services.sh
`,
      "scripts/start-services.sh": `
bash scripts/nested-services.sh
docker compose -f fixtures/services.yml up -d
docker build -f fixtures/Dockerfile -t local-test-app .
docker run --rm local-test-app
docker build -f fixtures/Dockerfile -t local-test-app:integration .
docker run --rm local-test-app:integration
`,
      "scripts/nested-services.sh": `docker run --rm nginx:1.27@sha256:${"b".repeat(64)}\n`,
      "fixtures/services.yml": `
services:
  search:
    image: elasticsearch:8.17.0@sha256:${"c".repeat(64)}
  object-store:
    image: minio/minio:RELEASE.2025-04-22T22-12-26Z
`,
      "fixtures/Dockerfile": `
FROM alpine:3.21@sha256:${"d".repeat(64)} AS base
RUN echo ready
FROM base AS build
FROM scratch
COPY --from=build /app /app
`,
      "unrelated/Dockerfile": "FROM ubuntu:24.04\n",
      "scripts/unrelated.sh": "docker run rabbitmq:4\n",
    });

    expect((await collectImageReferences(root)).toSorted()).toEqual([
      `docker.io/library/alpine:3.21@sha256:${"d".repeat(64)}`,
      `docker.io/library/elasticsearch:8.17.0@sha256:${"c".repeat(64)}`,
      `docker.io/library/nginx:1.27@sha256:${"b".repeat(64)}`,
      "docker.io/minio/minio:RELEASE.2025-04-22T22-12-26Z",
    ]);
  });

  test("discovers default compose services and terminates cyclic script references", async () => {
    const root = fixture({
      ".github/workflows/ci.yml": `
name: CI
on: push
jobs:
  integration:
    runs-on: ubuntu-latest
    steps:
      - run: bash scripts/start.sh
`,
      "scripts/start.sh": "bash scripts/restart.sh\ndocker compose up -d\n",
      "scripts/restart.sh": "bash scripts/start.sh\ndocker pull redis:7\n",
      "docker-compose.yml": "services:\n  db:\n    image: postgres:17\n",
    });

    expect((await collectImageReferences(root)).toSorted()).toEqual([
      "docker.io/library/postgres:17",
      "docker.io/library/redis:7",
    ]);
  });

  test("follows a referenced image variable file without treating unrelated text as inventory", async () => {
    const root = fixture({
      ".github/workflows/ci.yml": `
name: CI
on: push
jobs:
  integration:
    runs-on: ubuntu-latest
    steps:
      - run: bash scripts/browser.sh
`,
      "scripts/browser.sh": `
browser_image=$(cat fixtures/browser-image.txt)
docker run --rm "$browser_image"
`,
      "fixtures/browser-image.txt": `mcr.microsoft.com/playwright:v1.55.0-noble@sha256:${"e".repeat(64)}\n`,
      "fixtures/unrelated-image.txt": `ubuntu:24.04@sha256:${"f".repeat(64)}\n`,
    });

    expect(await collectImageReferences(root)).toEqual([
      `mcr.microsoft.com/playwright:v1.55.0-noble@sha256:${"e".repeat(64)}`,
    ]);
  });
});

describe("service image mirror inventory", () => {
  const references = [
    `docker.io/library/postgres:17@sha256:${"a".repeat(64)}`,
    `docker.io/library/redis:7@sha256:${"b".repeat(64)}`,
  ];
  const images = [
    {
      source: `docker.io/library/postgres:17@sha256:${"a".repeat(64)}`,
      name: "postgres-17",
    },
    {
      source: `docker.io/library/redis:7@sha256:${"b".repeat(64)}`,
      name: "redis-7",
    },
  ];

  test("accepts exactly the discovered image set regardless of ordering or repeated usage", () => {
    expect(
      compareMirrorImages([...references, ...references], images.toReversed()),
    ).toEqual([]);
  });

  test("reports every missing and stale source in the same comparison", () => {
    const errors = compareMirrorImages(references, [
      {
        source: `docker.io/library/postgres:17@sha256:${"a".repeat(64)}`,
        name: "postgres-17",
      },
      {
        source: `docker.io/library/nginx:1.27@sha256:${"b".repeat(64)}`,
        name: "nginx-1.27",
      },
    ]);

    expect(errors.join("\n")).toContain("docker.io/library/redis:7");
    expect(errors.join("\n")).toContain("docker.io/library/nginx:1.27");
    expect(errors.length).toBeGreaterThanOrEqual(2);
  });

  test("rejects duplicate sources even when their mirror names differ", () => {
    const errors = compareMirrorImages(references, [
      ...images,
      {
        source: `docker.io/library/postgres:17@sha256:${"a".repeat(64)}`,
        name: "postgres-alternate",
      },
    ]);

    expect(errors.join("\n")).toMatch(/duplicate/iu);
    expect(errors.join("\n")).toContain("docker.io/library/postgres:17");
  });

  test("rejects colliding mirror names even when the source set is complete", () => {
    const errors = compareMirrorImages(references, [
      { source: "docker.io/library/postgres:17", name: "database" },
      { source: "docker.io/library/redis:7", name: "database" },
    ]);

    expect(errors.join("\n")).toMatch(/duplicate/iu);
    expect(errors.join("\n")).toContain("database");
  });

  test.each([
    "postgres:17",
    "docker.io/postgres:17",
    "docker.io/library/postgres",
    "https://docker.io/library/postgres:17",
    "ghcr.io/example/postgres:17",
    "docker.io/library/postgres:17 extra",
  ])("rejects noncanonical or untagged mirror source %s", (source) => {
    expect(
      compareMirrorImages([source], [{ source, name: "postgres-17" }]).join(
        "\n",
      ),
    ).toMatch(/invalid|canonical|tag|registry/iu);
  });

  test.each(["", "Database", "../postgres", "postgres:17", "postgres 17"])(
    "rejects invalid mirror name %s",
    (name) => {
      expect(
        compareMirrorImages(
          ["docker.io/library/postgres:17"],
          [{ source: "docker.io/library/postgres:17", name }],
        ).join("\n"),
      ).toMatch(/invalid|name/iu);
    },
  );
});

describe("CI mirror enforcement", () => {
  const source = `docker.io/library/postgres:17@sha256:${"a".repeat(64)}`;
  const images = [{ source, name: "postgres" }];

  test("accepts a public upstream service with the inventory digest", () => {
    expect(
      compareCiMirrorReferences(
        [source.replace("docker.io/library/", "")],
        images,
      ),
    ).toEqual([]);
  });

  test("rejects a mirrored reference with a different digest", () => {
    const mismatched = `ghcr.io/stella/ci-mirror/postgres:17@sha256:${"b".repeat(64)}`;
    expect(compareCiMirrorReferences([mismatched], images)).toEqual([
      expect.stringContaining("digest-mismatched"),
    ]);
  });
});

describe("CI image publishing boundary", () => {
  test("routes unattended mirror failures through the scheduled workflow alerts", () => {
    const mirrorPath = ".github/workflows/mirror-ci-service-images.yml";
    const workflow: unknown = Bun.YAML.parse(
      readFileSync(path.join(import.meta.dir, "..", mirrorPath), "utf-8"),
    );
    if (
      typeof workflow !== "object" ||
      workflow === null ||
      !("name" in workflow)
    ) {
      throw new TypeError("Mirror workflow must declare a name");
    }
    expect(typeof workflow.name).toBe("string");
    const alerts: unknown = Bun.YAML.parse(
      readFileSync(
        path.join(
          import.meta.dir,
          "../.github/workflows/scheduled-run-alerts.yml",
        ),
        "utf-8",
      ),
    );

    expect(alerts).toHaveProperty(
      "on.workflow_run.workflows",
      expect.arrayContaining([workflow.name]),
    );
    expect(alerts).toHaveProperty(
      "jobs.notify.if",
      expect.stringContaining(`"${mirrorPath}"`),
    );
  });

  test("marks a pin-change pull request without privileges", () => {
    const marker: unknown = Bun.YAML.parse(
      readFileSync(
        path.join(
          import.meta.dir,
          "../.github/workflows/service-image-pin-change.yml",
        ),
        "utf-8",
      ),
    );
    expect(marker).toEqual(
      expect.objectContaining({
        name: "Service image pin change",
        on: { pull_request: { paths: ["scripts/ci-service-images.json"] } },
        permissions: {},
      }),
    );
    expect(JSON.stringify(marker)).not.toContain("secrets.");
    expect(JSON.stringify(marker)).not.toContain('"permissions":{"');
  });

  test("publishes only through manual, scheduled or merged pin-change runs with narrowly scoped job permissions", () => {
    const workflow: unknown = Bun.YAML.parse(
      readFileSync(
        path.join(
          import.meta.dir,
          "../.github/workflows/mirror-ci-service-images.yml",
        ),
        "utf-8",
      ),
    );

    expect(workflow).toEqual(
      expect.objectContaining({
        on: {
          workflow_dispatch: {
            inputs: {
              "pins-ref": expect.objectContaining({
                required: false,
                type: "string",
              }),
            },
          },
          schedule: expect.any(Array),
          push: {
            branches: ["main"],
            paths: ["scripts/ci-service-images.json"],
          },
          workflow_run: {
            workflows: ["Service image pin change"],
            types: ["requested"],
          },
        },
        permissions: {},
        jobs: expect.objectContaining({
          mirror: expect.objectContaining({
            permissions: { contents: "read", packages: "write" },
          }),
        }),
      }),
    );
    // A branch's or pull request's pins are data for main's code: dispatch
    // stays main-only, fork pull requests never run the job, and the branch
    // name or head SHA reaches the shell only through the environment.
    expect(workflow).toHaveProperty(
      "jobs.mirror.if",
      expect.stringContaining(
        "(github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main')",
      ),
    );
    expect(workflow).toHaveProperty(
      "jobs.mirror.if",
      expect.stringContaining(
        "github.event.workflow_run.head_repository.full_name == github.repository",
      ),
    );
    const steps: unknown =
      typeof workflow === "object" &&
      workflow !== null &&
      "jobs" in workflow &&
      typeof workflow.jobs === "object" &&
      workflow.jobs !== null &&
      "mirror" in workflow.jobs &&
      typeof workflow.jobs.mirror === "object" &&
      workflow.jobs.mirror !== null &&
      "steps" in workflow.jobs.mirror
        ? workflow.jobs.mirror.steps
        : undefined;
    expect(steps).toContainEqual({
      name: "Checkout",
      uses: expect.stringMatching(/^actions\/checkout@[0-9a-f]{40}$/u),
      with: { "persist-credentials": false },
    });
    expect(steps).toContainEqual(
      expect.objectContaining({
        id: "pins",
        env: {
          PINS_REF: `\${{ inputs.pins-ref }}`,
          PINS_SHA: `\${{ github.event.workflow_run.head_sha }}`,
        },
        run: expect.not.stringContaining("${{"),
      }),
    );
  });
});

describe("CI mirror lookup", () => {
  const reference = `ghcr.io/stella/ci-mirror/postgres:18@sha256:${"a".repeat(64)}`;

  test("retries a transient registry failure before reporting the mirror available", async () => {
    const answers = [
      { ok: false, detail: "ERROR: 502 Bad Gateway\n" },
      { ok: true, detail: "" },
    ];
    const waits: number[] = [];
    const lookup = await inspectMirror(
      reference,
      async () => answers.shift() ?? { ok: false, detail: "unexpected" },
      async (milliseconds) => {
        waits.push(milliseconds);
      },
      [1, 2],
    );
    expect(lookup).toEqual({ state: "available", detail: "" });
    expect(waits).toEqual([1]);
  });

  test("reports the last registry line once every retry failed", async () => {
    let calls = 0;
    const lookup = await inspectMirror(
      reference,
      async () => {
        calls += 1;
        return { ok: false, detail: "resolving\nERROR: i/o timeout\n\n" };
      },
      async () => {},
      [1, 2],
    );
    expect(calls).toBe(3);
    expect(lookup).toEqual({
      state: "unreachable",
      detail: "ERROR: i/o timeout",
    });
  });

  test("treats a digest the mirror does not hold as absent without retrying", async () => {
    let calls = 0;
    const lookup = await inspectMirror(
      reference,
      async () => {
        calls += 1;
        return { ok: false, detail: `ERROR: ${reference}: not found\n` };
      },
      async () => {
        throw new TypeError("An absent digest must not be retried");
      },
      [1, 2],
    );
    expect(calls).toBe(1);
    expect(lookup.state).toBe("absent");
  });

  test("waits a bounded time for a pin the base branch does not have", async () => {
    const answers = ["absent", "absent", "available"] as const;
    const waits: number[] = [];
    const lookup = await waitForNewPin(
      async () => ({ state: answers[waits.length] ?? "absent", detail: "" }),
      async (milliseconds) => {
        waits.push(milliseconds);
      },
      60,
      20,
    );
    expect(lookup.state).toBe("available");
    expect(waits).toEqual([20, 20]);

    let calls = 0;
    const exhausted = await waitForNewPin(
      async () => {
        calls += 1;
        return { state: "absent", detail: "not found" };
      },
      async () => {},
      60,
      20,
    );
    expect(exhausted.state).toBe("absent");
    expect(calls).toBe(4);

    const unreachable = await waitForNewPin(
      async () => ({ state: "unreachable", detail: "timeout" }),
      async () => {
        throw new TypeError("Only an absent digest waits");
      },
      60,
      20,
    );
    expect(unreachable.state).toBe("unreachable");
  });

  test("only a pin missing from the base inventory is new", () => {
    const image = mirrorImages.at(0);
    if (!image) {
      throw new TypeError("Image inventory is empty");
    }
    const mirrored = mirrorImageReference(image);
    expect(isNewPin(mirrored, mirrorImages)).toBe(false);
    expect(isNewPin(mirrored, [])).toBe(true);
    expect(isNewPin(mirrored, undefined)).toBe(false);
  });

  test("fails a merge group on an absent digest and warns everywhere else", () => {
    const absent = { state: "absent" as const, detail: "not found" };
    const unreachable = { state: "unreachable" as const, detail: "timeout" };
    const queued = mirrorFallback({
      reference,
      lookup: absent,
      eventName: "merge_group",
    });
    expect(queued.fail).toBe(true);
    expect(queued.message).toStartWith("::error title=ci-mirror-missing::");
    expect(queued.message).toContain('"Mirror CI service images" run');
    for (const [lookup, eventName] of [
      [absent, "pull_request"],
      [unreachable, "merge_group"],
      [unreachable, undefined],
    ] as const) {
      const fallback = mirrorFallback({ reference, lookup, eventName });
      expect(fallback.fail).toBe(false);
      expect(fallback.message).toStartWith(
        "::warning title=ci-mirror-fallback::",
      );
      expect(fallback.message).toContain(lookup.detail);
      expect(fallback.message).not.toContain("\n");
    }
  });
});

type MirrorScenario =
  | "success"
  | "copy-failure"
  | "digest-mismatch"
  | "inventory-failure"
  | "source-digest-failure"
  | "invalid-source-digest";

const runMirror = (scenario: MirrorScenario) => {
  const upstreamDigest = `sha256:${"a".repeat(64)}`;
  const cacheDigest = `sha256:${"b".repeat(64)}`;
  const root = fixture({
    "bin/bun": `#!/bin/bash
if [[ "$MIRROR_SCENARIO" == inventory-failure ]]; then exit 30; fi
printf 'docker.io/library/postgres:17@${upstreamDigest}\\tpostgres-17\\ndocker.io/library/redis:7@${cacheDigest}\\tredis-7\\n'
`,
    "bin/crane": `#!/bin/bash
printf '%s\\t' "$@" >> "$MIRROR_COMMAND_LOG"
printf '\\n' >> "$MIRROR_COMMAND_LOG"
case "$1" in
  copy)
    if [[ "$MIRROR_SCENARIO" == copy-failure ]]; then exit 31; fi
    ;;
  digest)
    case "$2" in
      docker.io/library/postgres:17@${upstreamDigest})
        if [[ "$MIRROR_SCENARIO" == source-digest-failure ]]; then exit 34; fi
        if [[ "$MIRROR_SCENARIO" == invalid-source-digest ]]; then
          printf 'not-a-digest\\n'
        else
          printf '%s\\n' '${upstreamDigest}'
        fi
        ;;
      docker.io/library/redis:7@${cacheDigest}|ghcr.io/stella/ci-mirror/redis-7:7) printf '%s\\n' '${cacheDigest}' ;;
      ghcr.io/stella/ci-mirror/postgres-17:17)
        if [[ "$MIRROR_SCENARIO" == digest-mismatch ]]; then
          printf '%s\\n' '${cacheDigest}'
        else
          printf '%s\\n' '${upstreamDigest}'
        fi
        ;;
      *) exit 32 ;;
    esac
    ;;
  *) exit 33 ;;
esac
`,
    "commands.tsv": "",
    "summary.md": "",
  });
  chmodSync(path.join(root, "bin/bun"), 0o755);
  chmodSync(path.join(root, "bin/crane"), 0o755);
  const result = Bun.spawnSync({
    cmd: [
      "bash",
      path.join(import.meta.dir, "ci-mirror-service-images.sh"),
      path.join(root, "output"),
    ],
    env: {
      ...process.env,
      PATH: `${path.join(root, "bin")}:${process.env["PATH"] ?? "/usr/bin:/bin"}`,
      MIRROR_COMMAND_LOG: path.join(root, "commands.tsv"),
      MIRROR_SCENARIO: scenario,
      GITHUB_STEP_SUMMARY: path.join(root, "summary.md"),
    },
  });
  const commands = readFileSync(path.join(root, "commands.tsv"), "utf-8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => line.trim().split("\t"));

  return {
    exitCode: result.exitCode,
    stderr: result.stderr.toString(),
    commands,
    digests: existsSync(path.join(root, "output/digests.tsv"))
      ? readFileSync(path.join(root, "output/digests.tsv"), "utf-8")
      : "",
    summary: readFileSync(path.join(root, "summary.md"), "utf-8"),
    upstreamDigest,
    cacheDigest,
  };
};

describe("registry copies and digest artifacts", () => {
  test("emits the validated inventory as actual tab-separated lines", () => {
    const result = Bun.spawnSync({
      cmd: [
        process.execPath,
        path.join(import.meta.dir, "ci-service-images.ts"),
        "--list",
      ],
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe(
      mirrorImages.map(({ source, name }) => `${source}\t${name}\n`).join(""),
    );
    expect(result.stdout.toString().trim().split("\n")).toHaveLength(
      mirrorImages.length,
    );
  });

  test("lists a branch inventory file after validating only its entries", () => {
    const upstream = `docker.io/library/postgres:19@sha256:${"c".repeat(64)}`;
    const root = fixture({
      "valid.json": JSON.stringify([{ source: upstream, name: "postgres" }]),
      "invalid.json": JSON.stringify([
        { source: "docker.io/library/postgres:19", name: "postgres" },
      ]),
      "malformed.json": JSON.stringify([{ source: upstream }]),
    });
    const list = (file: string) =>
      Bun.spawnSync({
        cmd: [
          process.execPath,
          path.join(import.meta.dir, "ci-service-images.ts"),
          "--list",
          path.join(root, file),
        ],
      });

    const valid = list("valid.json");
    expect(valid.exitCode).toBe(0);
    expect(valid.stdout.toString()).toBe(`${upstream}\tpostgres\n`);
    for (const file of ["invalid.json", "malformed.json"]) {
      const rejected = list(file);
      expect(rejected.exitCode, file).not.toBe(0);
      expect(rejected.stdout.toString(), file).toBe("");
    }
  });

  test("copies immutable platform indexes and records the verified target references", () => {
    const {
      exitCode,
      commands,
      digests,
      summary,
      upstreamDigest,
      cacheDigest,
    } = runMirror("success");

    expect(exitCode).toBe(0);
    const copies = commands.filter((command) => command.at(0) === "copy");
    expect(copies.map((command) => command.slice(-2))).toEqual([
      [
        `docker.io/library/postgres:17@${upstreamDigest}`,
        "ghcr.io/stella/ci-mirror/postgres-17:17",
      ],
      [
        `docker.io/library/redis:7@${cacheDigest}`,
        "ghcr.io/stella/ci-mirror/redis-7:7",
      ],
    ]);
    expect(
      copies.flat().some((argument) => argument.startsWith("--platform")),
    ).toBe(false);
    expect(digests).toBe(
      "source\treference\n" +
        `docker.io/library/postgres:17@${upstreamDigest}\tghcr.io/stella/ci-mirror/postgres-17@${upstreamDigest}\n` +
        `docker.io/library/redis:7@${cacheDigest}\tghcr.io/stella/ci-mirror/redis-7@${cacheDigest}\n`,
    );
    expect(summary).toContain(
      `ghcr.io/stella/ci-mirror/postgres-17@${upstreamDigest}`,
    );
    expect(summary).toContain(
      `ghcr.io/stella/ci-mirror/redis-7@${cacheDigest}`,
    );
  });

  test("stops at a failed copy without publishing the next image or recording an unverified digest", () => {
    const { exitCode, commands, digests, summary } = runMirror("copy-failure");

    expect(exitCode).not.toBe(0);
    expect(commands.filter((command) => command.at(0) === "copy")).toHaveLength(
      1,
    );
    expect(commands.flat()).not.toContain("docker.io/library/redis:7");
    expect(digests).toBe("source\treference\n");
    expect(summary).toBe("");
  });

  test("rejects a changed target manifest before recording its digest or copying the next image", () => {
    const { exitCode, commands, digests, summary, stderr } =
      runMirror("digest-mismatch");

    expect(stderr).toContain("Target digest differs from source");
    expect(exitCode).not.toBe(0);
    expect(commands).toContainEqual([
      "digest",
      "ghcr.io/stella/ci-mirror/postgres-17:17",
    ]);
    expect(commands.flat()).not.toContain("docker.io/library/redis:7");
    expect(digests).toBe("source\treference\n");
    expect(summary).toBe("");
  });

  test.each([
    "inventory-failure",
    "source-digest-failure",
    "invalid-source-digest",
  ] as const)("stops before copying when %s occurs", (scenario) => {
    const { exitCode, commands, digests, summary, stderr } =
      runMirror(scenario);

    expect(exitCode).not.toBe(0);
    expect(commands.filter((command) => command.at(0) === "copy")).toEqual([]);
    expect(commands.flat()).not.toContain("docker.io/library/redis:7");
    expect(digests).toBe(
      scenario === "inventory-failure" ? "" : "source\treference\n",
    );
    expect(summary).toBe("");
    expect(commands).toEqual(
      scenario === "inventory-failure"
        ? []
        : [
            [
              "digest",
              `docker.io/library/postgres:17@sha256:${"a".repeat(64)}`,
            ],
          ],
    );
    if (scenario === "invalid-source-digest") {
      expect(stderr).toContain("Invalid source digest");
    }
  });
});

describe("CI image resolution boundary", () => {
  test.each(mirrorImages)(
    "preserves the digest for $name across authenticated and upstream resolution",
    async (image) => {
      const upstream = image.source;
      const mirror = mirrorImageReference(image);
      expect(mirror.split("@").at(1)).toBe(upstream.split("@").at(1));
      expect(
        await resolveImageReference({
          reference: upstream,
          enabled: true,
          available: async () => true,
        }),
      ).toBe(mirror);
      expect(
        await resolveImageReference({
          reference: upstream,
          enabled: true,
          available: async () => false,
        }),
      ).toBe(upstream);
      expect(
        await resolveImageReference({
          reference: upstream,
          enabled: false,
          available: async () => {
            throw new TypeError(
              "Unauthenticated resolution must not query the mirror",
            );
          },
        }),
      ).toBe(upstream);
    },
  );

  test("rejects upstream and mirror digest drift in either direction", () => {
    for (const image of mirrorImages) {
      expect(
        compareCiMirrorReferences(
          [image.source, mirrorImageReference(image)],
          mirrorImages,
        ),
      ).toEqual([]);
      for (const reference of [image.source, mirrorImageReference(image)]) {
        const changed = reference.replace(
          /@sha256:[a-f0-9]{64}$/u,
          () => `@sha256:${"0".repeat(64)}`,
        );
        expect(changed).not.toBe(reference);
        expect(compareCiMirrorReferences([changed], mirrorImages)).toHaveLength(
          1,
        );
      }
    }
  });

  test("overrides only external FROM images, retaining platform-specific stages", () => {
    const image = mirrorImages.at(0);
    if (!image) {
      throw new TypeError("Image inventory is empty");
    }
    expect(
      dockerfileImages(
        `FROM --platform=$BUILDPLATFORM ${image.source} AS base\nFROM base AS build\nFROM ${image.source}\nFROM scratch`,
      ),
    ).toEqual([image.source]);
  });

  test.each([
    "",
    "--platform=$BUILDPLATFORM ",
    "--platform $TARGETPLATFORM ",
    "--custom-option=value ",
    "--custom-option value ",
    "--platform=linux/arm64 --custom-option value ",
    "--custom-option=value --platform linux/amd64 ",
    "--first one --second=two --third three ",
  ])("finds the pinned FROM image after flag tokens: %s", (flags) => {
    const image = mirrorImages.at(0);
    if (!image) {
      throw new TypeError("Image inventory is empty");
    }
    const flagValue = `example.test/flag-value:1@sha256:${"a".repeat(64)}`;
    expect(
      dockerfileImages(
        `FROM ${flags}${image.source} AS base\nFROM ${flags}base AS build\nFROM ${flags}scratch\nFROM --custom-option=${flagValue} scratch\nFROM --custom-option ${flagValue} scratch`,
      ),
    ).toEqual([image.source]);
  });

  test("rejects private mirror references outside CI-owned files", async () => {
    const image = mirrorImages.at(0);
    if (!image) {
      throw new TypeError("Image inventory is empty");
    }
    const reference = mirrorImageReference(image);
    const files = {
      "apps/example/Dockerfile": `FROM ${reference}`,
      "docker-compose.yml": `image: ${reference}`,
      ".github/workflows/example.yml": `image: ${reference}`,
      "scripts/ci-example.ts": `const image = "${reference}"`,
    };
    const root = fixture(files);
    expect(
      await compareProductMirrorReferences(root, Object.keys(files)),
    ).toEqual([
      "Product file references a CI mirror: apps/example/Dockerfile",
      "Product file references a CI mirror: docker-compose.yml",
    ]);
  });

  test("every reachable service and base is pinned to an inventoried upstream or mirror digest", async () => {
    const references = await collectImageReferences(
      path.resolve(import.meta.dir, ".."),
    );
    expect(references.length).toBeGreaterThan(0);
    expect(compareCiMirrorReferences(references, mirrorImages)).toEqual([]);
  });
});

describe("CI build and compose mapping", () => {
  test("maps Compose service images and Dockerfile bases without changing product definitions", async () => {
    const image = mirrorImages.at(0);
    if (!image) {
      throw new TypeError("Image inventory is empty");
    }
    const root = fixture({
      "docker/postgres/Dockerfile": `FROM ${image.source}`,
    });
    const text = `services:\n  postgres:\n    build:\n      context: .\n      dockerfile: docker/postgres/Dockerfile\n  database:\n    image: ${image.source}\n`;
    const mirror = mirrorImageReference(image);
    const overrides = await composeImageOverrides(
      text,
      async () => mirror,
      root,
    );
    expect(overrides).toEqual({
      services: {
        postgres: {
          build: {
            additional_contexts: { [image.source]: `docker-image://${mirror}` },
          },
        },
        database: { image: mirror },
      },
    });
    expect(
      await composeImageOverrides(text, async (reference) => reference, root),
    ).toEqual({ services: {} });
    expect(
      readFileSync(path.join(root, "docker/postgres/Dockerfile"), "utf-8"),
    ).toBe(`FROM ${image.source}`);
  });

  test.each([true, false])(
    "build CLI supplies pinned contexts only when the mirror is available: %s",
    (available) => {
      const image = mirrorImages.at(0);
      if (!image) {
        throw new TypeError("Image inventory is empty");
      }
      const root = fixture({
        Dockerfile: `FROM ${image.source}`,
        // A registry without the digest answers "not found", which is final.
        "bin/docker": `#!/bin/bash\nif [[ "$*" == *imagetools* ]]; then ${available ? "exit 0" : 'echo "ERROR: $4: not found" >&2; exit 1'}; fi\nprintf '%s\n' "$@" > "$BUILD_ARGS_LOG"\n`,
      });
      chmodSync(path.join(root, "bin/docker"), 0o755);
      const log = path.join(root, "args.txt");
      const result = Bun.spawnSync(
        [
          process.execPath,
          path.join(import.meta.dir, "ci-service-images.ts"),
          "--build",
          path.join(root, "Dockerfile"),
          "--",
          "--file",
          path.join(root, "Dockerfile"),
          "--tag",
          "example:ci",
          root,
        ],
        {
          env: {
            ...process.env,
            PATH: `${path.join(root, "bin")}:${process.env["PATH"] ?? ""}`,
            CI_IMAGE_MIRROR_ENABLED: "true",
            GITHUB_EVENT_NAME: "pull_request",
            BUILD_ARGS_LOG: log,
          },
        },
      );
      expect(result.exitCode).toBe(0);
      const args = readFileSync(log, "utf-8").trim().split("\n");
      expect(args.slice(0, 3)).toEqual(["buildx", "build", "--load"]);
      expect(args.includes("--build-context")).toBe(available);
      if (available) {
        expect(args).toContain(
          `${image.source}=docker-image://${mirrorImageReference(image)}`,
        );
      }
      expect(args.slice(-5)).toEqual([
        "--file",
        path.join(root, "Dockerfile"),
        "--tag",
        "example:ci",
        root,
      ]);
    },
  );
});
