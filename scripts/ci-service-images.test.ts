import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  escapeField,
  formatSummary,
  summarizeLookups,
} from "./ci-mirror-summary";
import {
  BRANCH_PIN_LIMITS,
  branchPins,
  classifyPullFailure,
  collectImageReferences,
  compareCiMirrorReferences,
  compareMirrorImages,
  compareProductMirrorReferences,
  describePullProgress,
  dockerfileImages,
  fallbackWarning,
  inspectMirror,
  INVENTORY_FILE,
  lookupLine,
  MIRROR_LOOKUP_DEADLINE_MS,
  mirrorImageReference,
  planComposeImages,
  pullPinnedImage,
  redactDiagnostic,
  repositoryIdentity,
  resolveImageReference,
  syncInventoryFile,
  syncInventorySources,
  validateInventory,
} from "./ci-service-images";
import mirrorImages from "./ci-service-images.json" with { type: "json" };
import { assertNodeRuntime } from "./node-runtime";
import {
  IMAGE_PULL_SCHEDULE,
  LARGE_IMAGE_PULL_SCHEDULE,
} from "./registry-retry";

// Dynamic reads consume temporary fixtures (step summaries, command logs,
// synced inventories) and the repository's JSON inventory, never a tracked
// Markdown file.
export const CI_MARKDOWN_READER_INPUTS = [] as const;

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
  test("Node images and cloud setup stay on the supported runtime line", () => {
    const selector = readFileSync(
      path.join(import.meta.dir, "../.node-version"),
      "utf-8",
    ).trim();
    expect(Bun.semver.satisfies(selector, "^26.15.1")).toBe(true);
    const prefix = "docker.io/library/node:";
    const nodes = mirrorImages.filter(({ source }) =>
      source.startsWith(prefix),
    );
    expect(nodes.length).toBeGreaterThan(0);
    for (const { source } of nodes) {
      const version =
        /^\d+\.\d+\.\d+(?=-(?:bookworm-)?slim@|@)/u.exec(
          source.slice(prefix.length),
        )?.[0] ?? "";
      assertNodeRuntime({ version, selector });
    }
  });

  test("runtime comparison agrees with stable same-major semver ordering", () => {
    const selector = "26.15.1";
    for (const version of [
      "26.9.9",
      "26.15.0",
      selector,
      "26.15.10",
      "26.16.0",
      "26.16.0-rc.1",
      "27.0.0",
      "latest",
    ]) {
      const check = () => assertNodeRuntime({ version, selector });
      if (Bun.semver.satisfies(version, `^${selector}`)) {
        expect(check).not.toThrow();
      } else {
        expect(check).toThrow(/Node|stable/u);
      }
    }
  });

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

  test("publishes only through manual, scheduled or merged pin-change runs on main, never from a pull request", () => {
    const workflow: unknown = Bun.YAML.parse(
      readFileSync(
        path.join(
          import.meta.dir,
          "../.github/workflows/mirror-ci-service-images.yml",
        ),
        "utf-8",
      ),
    );

    // No pull request, pull_request_target or workflow_run trigger: nothing
    // a pull request or a fork does starts this job.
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
        },
        permissions: {},
        jobs: {
          mirror: expect.objectContaining({
            permissions: { contents: "read", packages: "write" },
          }),
        },
      }),
    );
    // Dispatch runs main's code only; the branch name reaches the shell only
    // through the environment.
    expect(workflow).toHaveProperty(
      "jobs.mirror.if",
      expect.stringContaining(
        "github.event_name != 'workflow_dispatch' || github.ref == 'refs/heads/main'",
      ),
    );
    const steps = record(workflow, "jobs", "mirror")["steps"];
    expect(steps).toContainEqual({
      name: "Checkout",
      uses: expect.stringMatching(/^actions\/checkout@[0-9a-f]{40}$/u),
      with: { "persist-credentials": false },
    });
    expect(
      (Array.isArray(steps) ? steps : []).filter((step: unknown) =>
        JSON.stringify(step).includes('"uses":"actions/checkout@'),
      ),
    ).toHaveLength(1);
    expect(steps).toContainEqual(
      expect.objectContaining({
        id: "pins",
        env: { PINS_REF: `\${{ inputs.pins-ref }}` },
        run: expect.not.stringContaining("${{"),
      }),
    );
  });
});

const record = (value: unknown, ...keys: string[]): Record<string, unknown> => {
  let current: unknown = value;
  for (const key of keys) {
    if (typeof current !== "object" || current === null || !(key in current)) {
      throw new TypeError(`missing ${keys.join(".")}`);
    }
    current = Object.fromEntries(Object.entries(current))[key];
  }
  if (typeof current !== "object" || current === null) {
    throw new TypeError(`${keys.join(".")} is not an object`);
  }
  return Object.fromEntries(Object.entries(current));
};

const stepRun = (steps: unknown, id: string) => {
  const list: unknown[] = Array.isArray(steps) ? steps : [];
  for (const step of list) {
    if (
      typeof step === "object" &&
      step !== null &&
      "id" in step &&
      step.id === id &&
      "run" in step &&
      typeof step.run === "string"
    ) {
      return step.run;
    }
  }
  return undefined;
};

describe("reading a branch pin list", () => {
  const steps = record(
    Bun.YAML.parse(
      readFileSync(
        path.join(
          import.meta.dir,
          "../.github/workflows/mirror-ci-service-images.yml",
        ),
        "utf-8",
      ),
    ),
    "jobs",
    "mirror",
  )["steps"];
  const script = stepRun(steps, "pins");
  const read = (type: string, size: string) => {
    if (script === undefined) {
      throw new TypeError("pin list step required");
    }
    const root = fixture({
      "bin/git": `#!/bin/bash
case "$1 $2" in
  "fetch "*) exit 0 ;;
  "cat-file -t") printf '%s\\n' "$PIN_TYPE" ;;
  "cat-file -s") printf '%s\\n' "$PIN_SIZE" ;;
  "cat-file blob") printf '[]' ;;
  *) exit 50 ;;
esac
`,
      output: "",
    });
    chmodSync(path.join(root, "bin/git"), 0o755);
    const result = Bun.spawnSync({
      cmd: ["bash", "-c", script],
      cwd: path.join(import.meta.dir, ".."),
      env: {
        PATH: `${path.join(root, "bin")}:${process.env["PATH"] ?? ""}`,
        PINS_REF: "deps/postgres",
        PIN_TYPE: type,
        PIN_SIZE: size,
        RUNNER_TEMP: root,
        GITHUB_OUTPUT: path.join(root, "output"),
      },
    });
    return {
      exitCode: result.exitCode,
      written: existsSync(path.join(root, "ci-service-images.json")),
    };
  };

  test("reads a file of at most 64 KiB", () => {
    expect(read("blob", "65536")).toEqual({ exitCode: 0, written: true });
  });

  test("refuses another object type or a larger file before reading it", () => {
    for (const [type, size] of [
      ["tree", "10"],
      ["blob", "65537"],
    ]) {
      const result = read(type ?? "", size ?? "");
      expect(result.exitCode, type).not.toBe(0);
      expect(result.written, type).toBe(false);
    }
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
      { delays: [1, 2] },
    );
    expect(lookup).toEqual({ state: "available", detail: "" });
    expect(waits).toEqual([1]);
  });

  test("falls back to the pinned source after the mirror repeatedly refuses access", async () => {
    const pinned = mirrorImages.at(0);
    if (!pinned) {
      throw new TypeError("Image inventory is empty");
    }
    const detail = "ERROR: failed to authorize: 403 Forbidden";
    const attempts: [string, number][] = [];
    let clock = 0;
    const resolved = await resolveImageReference({
      reference: pinned.source,
      enabled: true,
      available: async (mirror) => {
        const lookup = await inspectMirror(
          mirror,
          async (target, timeoutMs) => {
            attempts.push([target, timeoutMs]);
            return { ok: false, detail: `resolving\n${detail}\n\n` };
          },
          async (milliseconds) => {
            clock += milliseconds;
          },
          { now: () => clock },
        );
        expect(lookup).toEqual({ state: "unreachable", detail });
        expect(fallbackWarning(mirror, lookup)).toContain(detail);
        return lookup.state === "available";
      },
    });
    const mirror = mirrorImageReference(pinned);
    expect(attempts).toEqual([
      [mirror, 45_000],
      [mirror, 43_000],
      [mirror, 38_000],
    ]);
    expect(resolved).toBe(pinned.source);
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
      { delays: [1, 2] },
    );
    expect(calls).toBe(1);
    expect(lookup.state).toBe("absent");
  });

  test("the whole lookup ends within its deadline, waits included", async () => {
    let clock = 0;
    const timeouts: number[] = [];
    const lookup = await inspectMirror(
      reference,
      async (_reference, timeoutMs) => {
        timeouts.push(timeoutMs);
        clock += 20_000;
        return { ok: false, detail: "ERROR: i/o timeout" };
      },
      async (milliseconds) => {
        clock += milliseconds;
      },
      { delays: [2000, 5000], deadlineMs: 45_000, now: () => clock },
    );
    expect(lookup.state).toBe("unreachable");
    // Each attempt gets only the time left; no wait starts past the deadline.
    expect(timeouts).toEqual([45_000, 23_000]);
    expect(clock).toBeLessThanOrEqual(45_000 + 20_000);
    expect(MIRROR_LOOKUP_DEADLINE_MS).toBeLessThan(180_000 / 2);
    const exhausted = await inspectMirror(
      reference,
      async () => {
        throw new TypeError("No attempt starts after the deadline");
      },
      async () => {},
      { delays: [], deadlineMs: 0, now: () => 0 },
    );
    expect(exhausted).toEqual({
      state: "unreachable",
      detail: "mirror lookup deadline reached",
    });
  });

  test("credentials are redacted from registry output before it is logged", async () => {
    const secrets = [
      "https://user:s3cr3t@ghcr.io/v2/x",
      "Authorization: Bearer abcdefghijklmnop",
      "token=ghs_abcdefghijklmnopqrstuvwxyz0123456789",
      "password: hunter2",
      "github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz",
      "dGhpcyBpcyBhIGxvbmcgYmFzZTY0IGVuY29kZWQgdG9rZW4gdmFsdWU=",
    ];
    for (const secret of secrets) {
      const redacted = redactDiagnostic(`ERROR: ${secret} failed`);
      for (const part of [
        "s3cr3t",
        "abcdefghijklmnop",
        "ghs_",
        "hunter2",
        "github_pat_",
        "dGhpcyBp",
      ]) {
        expect(redacted, secret).not.toContain(part);
      }
    }
    // Digests stay readable.
    const digest = `sha256:${"a".repeat(64)}`;
    expect(redactDiagnostic(`ERROR: x@${digest}: not found`)).toContain(digest);
    const lookup = await inspectMirror(
      reference,
      async () => ({
        ok: false,
        detail: "GET https://u:pw@ghcr.io/v2: denied",
      }),
      async () => {},
      { delays: [] },
    );
    expect(lookup.detail).not.toContain("u:pw@");
  });

  test("a fallback is a visible warning carrying the registry's answer", () => {
    for (const lookup of [
      { state: "absent" as const, detail: "not found" },
      { state: "unreachable" as const, detail: "denied" },
    ]) {
      const warning = fallbackWarning(reference, lookup);
      expect(warning).toStartWith("::warning title=ci-mirror-fallback::");
      expect(warning).toContain(lookup.detail);
      expect(warning).not.toContain("\n");
    }
  });

  test("a disabled mirror and an unlisted reference are reported, never failed", async () => {
    const image = mirrorImages.at(0);
    if (!image) {
      throw new TypeError("Image inventory is empty");
    }
    const disabled: string[] = [];
    expect(
      await resolveImageReference({
        reference: image.source,
        enabled: false,
        available: async () => {
          throw new TypeError("A disabled mirror is not queried");
        },
        disabled: (mirror) => {
          disabled.push(mirror);
        },
      }),
    ).toBe(image.source);
    expect(disabled).toEqual([mirrorImageReference(image)]);
    const unlisted: string[] = [];
    const elsewhere = `docker.io/library/example:1@sha256:${"9".repeat(64)}`;
    expect(
      await resolveImageReference({
        reference: elsewhere,
        enabled: true,
        available: async () => {
          throw new TypeError("An unlisted reference is not queried");
        },
        unlisted: (listed) => {
          unlisted.push(listed);
        },
      }),
    ).toBe(elsewhere);
    expect(unlisted).toEqual([elsewhere]);
  });
});

describe("pin list spelling", () => {
  const digest = `sha256:${"1".repeat(64)}`;
  const base = [
    { source: `docker.io/library/postgres:18@${digest}`, name: "postgres" },
  ];

  test("folds Docker Hub host names and refuses them in a pin list", () => {
    for (const source of [
      `index.docker.io/library/postgres:18@${digest}`,
      `registry-1.docker.io/library/postgres:18@${digest}`,
      `registry.hub.docker.com/library/postgres:18@${digest}`,
    ]) {
      expect(repositoryIdentity(source), source).toBe(
        "docker.io/library/postgres",
      );
      expect(
        validateInventory([{ source, name: "database" }]).join("\n"),
        source,
      ).toContain("Invalid mirror source");
    }
  });

  test("refuses a source without both tag and digest, or not lowercase", () => {
    for (const source of [
      `docker.io/library/postgres@${digest}`,
      "docker.io/library/postgres:18",
      `docker.io/library/Postgres:18@${digest}`,
      `docker.io/postgres:18@${digest}`,
    ]) {
      expect(
        validateInventory([{ source, name: "database" }]).join("\n"),
        source,
      ).toContain("Invalid mirror source");
    }
    expect(repositoryIdentity(`docker.io/library/postgres@${digest}`)).toBe(
      undefined,
    );
  });

  test("an existing family respelled under a new name is not new", () => {
    for (const source of [
      `index.docker.io/library/postgres:18@${digest}`,
      `registry-1.docker.io/library/postgres:19@${"2".repeat(64).replace(/^/u, "sha256:")}`,
      `docker.io/library/postgres@${digest}`,
    ]) {
      const { images, problems } = branchPins(
        JSON.stringify([...base, { name: "database", source }]),
        base,
      );
      expect(images, source).toEqual([]);
      expect(problems.length, source).toBeGreaterThan(0);
    }
  });

  test("a rename that keeps its source byte for byte is refused", () => {
    const { images, problems } = branchPins(
      JSON.stringify([{ ...base[0], name: "database" }]),
      base,
    );
    expect(images).toEqual([]);
    expect(problems.join("\n")).toContain(
      "which main mirrors as postgres; a renamed image merges through review first",
    );
  });

  test("an invalid entry is passed through and never blocks another entry", () => {
    const valid = {
      source: `docker.io/library/redis:8@sha256:${"2".repeat(64)}`,
      name: "redis",
    };
    const invalid = `index.docker.io/library/postgres:18@${digest}`;
    const root = fixture({
      "scripts/ci-service-images.json": JSON.stringify([
        { source: invalid, name: "database" },
        valid,
      ]),
      Dockerfile: `FROM ${invalid}\nFROM ${valid.source}\n`,
      "compose.yml": `services:\n  db:\n    image: ${invalid}\n  cache:\n    image: ${valid.source}\n`,
      // The mirror serves everything it is asked for.
      "bin/docker": "#!/bin/bash\nexit 0\n",
    });
    chmodSync(path.join(root, "bin/docker"), 0o755);
    copyFileSync(
      path.join(import.meta.dir, "ci-service-images.ts"),
      path.join(root, "scripts/ci-service-images.ts"),
    );
    copyFileSync(
      path.join(import.meta.dir, "registry-retry.ts"),
      path.join(root, "scripts/registry-retry.ts"),
    );
    symlinkSync(
      path.join(import.meta.dir, "../packages"),
      path.join(root, "packages"),
    );
    const run = (...args: string[]) =>
      Bun.spawnSync({
        cmd: [
          process.execPath,
          path.join(root, "scripts/ci-service-images.ts"),
          ...args,
        ],
        env: {
          PATH: `${path.join(root, "bin")}:${process.env["PATH"] ?? ""}`,
          CI_IMAGE_MIRROR_ENABLED: "true",
          // Retry waits are not what these fixtures test.
          CI_IMAGE_PULL_WAIT_SCALE: "0",
        },
      });
    const mirrored = `ghcr.io/stella/ci-mirror/redis:8@sha256:${"2".repeat(64)}`;
    const resolvedValid = run("--image", valid.source);
    expect(resolvedValid.exitCode).toBe(0);
    expect(resolvedValid.stdout.toString()).toBe(`${mirrored}\n`);
    const resolvedInvalid = run("--image", invalid);
    expect(resolvedInvalid.exitCode).toBe(0);
    expect(resolvedInvalid.stdout.toString()).toBe(`${invalid}\n`);
    expect(resolvedInvalid.stderr.toString()).toContain(
      '"decision":"not-in-inventory"',
    );
    for (const args of [
      ["--resolve"],
      ["--compose", path.join(root, "compose.yml")],
      ["--build-contexts", path.join(root, "Dockerfile")],
    ]) {
      const result = run(...args);
      expect(result.exitCode, args.join(" ")).toBe(0);
      expect(result.stdout.toString(), args.join(" ")).toContain(mirrored);
      expect(result.stdout.toString(), args.join(" ")).not.toContain(
        "ci-mirror/database",
      );
    }
  });
});

describe("branch pin lists", () => {
  const main = [
    {
      source: `docker.io/library/postgres:18@sha256:${"1".repeat(64)}`,
      name: "postgres",
    },
    {
      source: `docker.io/library/redis:8@sha256:${"2".repeat(64)}`,
      name: "redis",
    },
  ];
  const pin = (name: string, repository: string, digit: string) => ({
    source: `${repository}:1@sha256:${digit.repeat(64)}`,
    name,
  });
  const plan = (images: unknown, limits = BRANCH_PIN_LIMITS) =>
    branchPins(JSON.stringify(images), main, limits);

  test("lists only the new digests of names main already maps to the same repository", () => {
    const bumped = pin("postgres", "docker.io/library/postgres", "3");
    expect(plan([bumped, main[1]])).toEqual({ images: [bumped], problems: [] });
    expect(plan(main)).toEqual({ images: [], problems: [] });
  });

  test("leaves a new image family to the push trigger after review", () => {
    expect(
      plan([...main, pin("mysql", "docker.io/library/mysql", "3")]),
    ).toEqual({ images: [], problems: [] });
  });

  test("refuses an image main mirrors under another name", () => {
    const { images, problems } = plan([
      ...main,
      pin("database", "docker.io/library/postgres", "3"),
    ]);
    expect(images).toEqual([]);
    expect(problems.join("\n")).toContain(
      "copies docker.io/library/postgres, which main mirrors as postgres",
    );
  });

  test("refuses another upstream repository or registry under an existing name", () => {
    for (const repository of [
      "attacker.example/postgres",
      "docker.io/someone/postgres",
    ]) {
      const { images, problems } = plan([pin("postgres", repository, "3")]);
      expect(images, repository).toEqual([]);
      expect(problems.join("\n"), repository).toContain(
        "copies docker.io/library/postgres on main",
      );
    }
  });

  test("refuses more new digests than one run may mirror", () => {
    const added = ["3", "4", "5"].map((digit) =>
      pin("postgres", "docker.io/library/postgres", digit),
    );
    const { images, problems } = plan(added, {
      ...BRANCH_PIN_LIMITS,
      newPins: 2,
    });
    expect(images).toEqual([]);
    expect(problems.join("\n")).toContain(
      "at most 2 are mirrored before review",
    );
  });

  test("refuses an oversized, overlong, malformed or invalid list", () => {
    const cases: [
      string,
      unknown,
      Partial<typeof BRANCH_PIN_LIMITS>,
      string,
    ][] = [
      ["bytes", main, { bytes: 10 }, "exceeds 10 bytes"],
      ["entries", main, { entries: 1 }, "more than 1 entries"],
      ["shape", [{ source: main[0]?.source }], {}, "source and name strings"],
      ["object", { postgres: main[0] }, {}, "source and name strings"],
      [
        "unpinned",
        [{ source: "docker.io/library/postgres:19", name: "postgres" }],
        {},
        "Invalid mirror source",
      ],
    ];
    for (const [label, images, limits, expected] of cases) {
      const result = plan(images, { ...BRANCH_PIN_LIMITS, ...limits });
      expect(result.images, label).toEqual([]);
      expect(result.problems.join("\n"), label).toContain(expected);
    }
    const broken = branchPins("[{", main);
    expect(broken.problems.join("\n")).toContain("not valid JSON");
  });
});

type MirrorScenario =
  | "success"
  | "copy-failure"
  | "digest-mismatch"
  | "inventory-failure"
  | "upstream-tag-moved"
  | "already-held"
  | "tag-taken"
  | "mirror-lookup-failure";

const runMirror = (scenario: MirrorScenario) => {
  const upstreamDigest = `sha256:${"a".repeat(64)}`;
  const cacheDigest = `sha256:${"b".repeat(64)}`;
  const otherDigest = `sha256:${"c".repeat(64)}`;
  const postgres = "ghcr.io/stella/ci-mirror/postgres-17";
  // What the registries answer: a digest, "absent" (manifest unknown),
  // "error" (any other failure) or an invalid answer. A ref not listed is
  // absent. The last line for a ref wins, so copies add to it.
  const answers: [string, string][] = [
    ["docker.io/library/postgres:17", upstreamDigest],
    ["docker.io/library/redis:7", cacheDigest],
  ];
  if (scenario === "upstream-tag-moved") {
    answers.push(["docker.io/library/postgres:17", otherDigest]);
  }
  if (scenario === "already-held") {
    answers.push([`${postgres}@${upstreamDigest}`, upstreamDigest]);
  }
  if (scenario === "tag-taken") {
    answers.push([`${postgres}:17`, otherDigest]);
  }
  if (scenario === "mirror-lookup-failure") {
    answers.push([`${postgres}:17`, "error"]);
  }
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
    source="$4" destination="$5" digest="\${4##*@}"
    repository="\${destination%%@*}"
    if [[ "$destination" != *@* ]]; then
      repository="\${destination%:*}"
      printf '%s\\t%s\\n' "$destination" "$digest" >> "$MIRROR_ANSWERS"
    fi
    if [[ "$MIRROR_SCENARIO" == digest-mismatch ]]; then
      printf '%s\\t%s\\n' "$repository@$digest" '${cacheDigest}' >> "$MIRROR_ANSWERS"
    else
      printf '%s\\t%s\\n' "$repository@$digest" "$digest" >> "$MIRROR_ANSWERS"
    fi
    ;;
  digest)
    answer=$(awk -F'\\t' -v ref="$2" '$1 == ref { value = $2 } END { print value }' "$MIRROR_ANSWERS")
    case "$answer" in
      ""|absent) echo "GET https://example: MANIFEST_UNKNOWN: manifest unknown" >&2; exit 1 ;;
      error) echo "Get https://example: connection reset by peer" >&2; exit 1 ;;
      *) printf '%s\\n' "$answer" ;;
    esac
    ;;
  *) exit 33 ;;
esac
`,
    answers: answers.map((line) => `${line.join("\t")}\n`).join(""),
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
      MIRROR_ANSWERS: path.join(root, "answers"),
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
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
    commands,
    copies: commands
      .filter((command) => command.at(0) === "copy")
      .map((command) => command.slice(-2)),
    digests: existsSync(path.join(root, "output/digests.tsv"))
      ? readFileSync(path.join(root, "output/digests.tsv"), "utf-8")
      : "",
    summary: readFileSync(path.join(root, "summary.md"), "utf-8"),
    upstreamDigest,
    cacheDigest,
    otherDigest,
  };
};

const OCI_INDEX = "application/vnd.oci.image.index.v1+json";
const OCI_IMAGE = "application/vnd.oci.image.manifest.v1+json";

type RegistryShape = {
  maxBytes: string;
  /** The upstream tag names another digest than the pin. */
  tagMoved?: boolean;
  top?: unknown;
  child?: unknown;
};

const runUnreviewedMirror = ({
  maxBytes,
  top,
  child,
  tagMoved = false,
}: RegistryShape) => {
  const digest = `sha256:${"d".repeat(64)}`;
  const childDigest = `sha256:${"e".repeat(64)}`;
  const source = `docker.io/library/postgres:19@${digest}`;
  const root = fixture({
    "bin/bun": `#!/bin/bash
printf '%s\\n' "$*" >> "$MIRROR_COMMAND_LOG"
printf '${source}\\tpostgres\\n'
`,
    "bin/crane": `#!/bin/bash
printf '%s\\t' "$@" >> "$MIRROR_COMMAND_LOG"
printf '\\n' >> "$MIRROR_COMMAND_LOG"
case "$1" in
  manifest)
    case "$2" in
      ${source}) cat "$MIRROR_ROOT/top.json" ;;
      docker.io/library/postgres@${childDigest}) cat "$MIRROR_ROOT/child.json" ;;
      *) exit 40 ;;
    esac
    ;;
  digest)
    # The mirror holds nothing until a copy; the upstream tag names the pin
    # unless it has moved.
    if [[ "$2" == ghcr.io/* && ! -f "$MIRROR_ROOT/copied" ]]; then
      echo "MANIFEST_UNKNOWN: manifest unknown" >&2
      exit 1
    fi
    if [[ "$2" == docker.io/library/postgres:19 && -n "$MIRROR_TAG_MOVED" ]]; then
      printf 'sha256:%s\\n' "$(printf 'f%.0s' {1..64})"
      exit 0
    fi
    printf '%s\\n' '${digest}'
    ;;
  copy) touch "$MIRROR_ROOT/copied" ;;
  *) exit 41 ;;
esac
`,
    "top.json": JSON.stringify(
      top ?? {
        mediaType: OCI_INDEX,
        manifests: [
          { mediaType: OCI_IMAGE, digest: childDigest },
          { mediaType: OCI_IMAGE, digest: childDigest },
        ],
      },
    ),
    "child.json": JSON.stringify(
      child ?? {
        mediaType: OCI_IMAGE,
        config: { size: 100 },
        layers: [{ size: 700 }],
      },
    ),
    "inventory.json": "[]",
    "summary.md": "",
  });
  chmodSync(path.join(root, "bin/bun"), 0o755);
  chmodSync(path.join(root, "bin/crane"), 0o755);
  writeFileSync(path.join(root, "commands.tsv"), "");
  const result = Bun.spawnSync({
    cmd: [
      "bash",
      path.join(import.meta.dir, "ci-mirror-service-images.sh"),
      path.join(root, "output"),
      path.join(root, "inventory.json"),
    ],
    env: {
      ...process.env,
      PATH: `${path.join(root, "bin")}:${process.env["PATH"] ?? "/usr/bin:/bin"}`,
      MIRROR_COMMAND_LOG: path.join(root, "commands.tsv"),
      MIRROR_ROOT: root,
      MIRROR_TAG_MOVED: tagMoved ? "1" : "",
      CI_MIRROR_MAX_NEW_BYTES: maxBytes,
      GITHUB_STEP_SUMMARY: path.join(root, "summary.md"),
    },
  });
  const commands = readFileSync(path.join(root, "commands.tsv"), "utf-8")
    .trim()
    .split("\n")
    .map((line) => line.trim().split("\t"));
  return {
    exitCode: result.exitCode,
    stderr: result.stderr.toString(),
    copied: commands.some((command) => command.at(0) === "copy"),
    commands,
    digest,
    childDigest,
    root,
  };
};

describe("branch registry copies", () => {
  test("copy a branch's new pin under its upstream tag", () => {
    const { exitCode, commands, root } = runUnreviewedMirror({
      maxBytes: "1600",
    });
    expect(exitCode).toBe(0);
    expect(commands.at(0)?.join("\t")).toEndWith(
      ` --list ${path.join(root, "inventory.json")}`,
    );
    const copies = commands.filter((command) => command.at(0) === "copy");
    expect(copies.map((command) => command.at(-1))).toEqual([
      "ghcr.io/stella/ci-mirror/postgres:19",
    ]);
  });

  test("measure a single image as well as an index", () => {
    const single = runUnreviewedMirror({
      maxBytes: "800",
      top: {
        mediaType: OCI_IMAGE,
        config: { size: 100 },
        layers: [{ size: 700 }],
      },
    });
    expect(single.exitCode).toBe(0);
    expect(single.copied).toBe(true);
  });

  test("refuse a branch pin whose upstream tag now names another digest", () => {
    const { exitCode, stderr, copied } = runUnreviewedMirror({
      maxBytes: "1600",
      tagMoved: true,
    });
    expect(exitCode).not.toBe(0);
    expect(copied).toBe(false);
    expect(stderr).toContain("::error title=ci-mirror-refused::");
    expect(stderr).toContain(
      "A branch dispatch mirrors only what an upstream tag",
    );
  });

  test("refuse images above the size limit before copying anything", () => {
    const { exitCode, stderr, copied } = runUnreviewedMirror({
      maxBytes: "1599",
    });
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("::error title=ci-mirror-refused::");
    expect(stderr).toContain("at most 1599");
    expect(copied).toBe(false);
  });

  describe("refuses a manifest whose content could escape measurement", () => {
    const image = (layers: unknown, config?: unknown) => ({
      mediaType: OCI_IMAGE,
      config: config === undefined ? { size: 1 } : config,
      layers,
    });
    const index = (manifests: unknown, mediaType: unknown = OCI_INDEX) => ({
      mediaType,
      manifests,
    });
    const childDigest = `sha256:${"e".repeat(64)}`;
    const cases: [string, RegistryShape][] = [
      // A child index has no layers of its own and would count as zero.
      [
        "nested index",
        {
          maxBytes: "999999",
          top: index([{ mediaType: OCI_INDEX, digest: childDigest }]),
        },
      ],
      [
        "child that is an index",
        { maxBytes: "999999", child: index([], OCI_INDEX) },
      ],
      [
        "unknown top type",
        { maxBytes: "999999", top: { mediaType: "application/x-unknown" } },
      ],
      ["missing top type", { maxBytes: "999999", top: { manifests: [] } }],
      [
        "unknown child type",
        {
          maxBytes: "999999",
          top: index([
            { mediaType: "application/x-unknown", digest: childDigest },
          ]),
        },
      ],
      ["empty index", { maxBytes: "999999", top: index([]) }],
      [
        "too many images",
        {
          maxBytes: "999999",
          top: index(
            Array.from({ length: 65 }, () => ({
              mediaType: OCI_IMAGE,
              digest: childDigest,
            })),
          ),
        },
      ],
      [
        "malformed child digest",
        {
          maxBytes: "999999",
          top: index([{ mediaType: OCI_IMAGE, digest: "sha256:../x" }]),
        },
      ],
      ["text size", { maxBytes: "999999", child: image([{ size: "700" }]) }],
      ["negative size", { maxBytes: "999999", child: image([{ size: -700 }]) }],
      [
        "fractional size",
        { maxBytes: "999999", child: image([{ size: 0.5 }]) },
      ],
      ["huge size", { maxBytes: "999999", child: image([{ size: 1e16 }]) }],
      ["missing config", { maxBytes: "999999", child: image([], null) }],
      [
        "too many layers",
        {
          maxBytes: "999999",
          child: image(Array.from({ length: 513 }, () => ({ size: 1 }))),
        },
      ],
      ["invalid limit", { maxBytes: "lots" }],
    ];

    test.each(cases)("%s", (label, shape) => {
      const { exitCode, copied } = runUnreviewedMirror(shape);
      expect(exitCode, label).not.toBe(0);
      expect(copied, label).toBe(false);
    });
  });
});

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

  test("lists only the allowed new pins of an unreviewed inventory file", () => {
    const first = mirrorImages.at(0);
    if (!first) {
      throw new TypeError("Image inventory is empty");
    }
    const digest = first.source.split("@").at(1) ?? "";
    const bumped = {
      ...first,
      source: first.source.replace(digest, () => `sha256:${"c".repeat(64)}`),
    };
    const root = fixture({
      "valid.json": JSON.stringify([bumped, ...mirrorImages.slice(1)]),
      "foreign.json": JSON.stringify([
        {
          ...bumped,
          source: bumped.source.replace(/^[^/]+/u, "attacker.example"),
        },
      ]),
      "new-name.json": JSON.stringify([{ ...bumped, name: "unreviewed" }]),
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
    expect(valid.stdout.toString()).toBe(`${bumped.source}\t${bumped.name}\n`);
    for (const file of ["foreign.json", "new-name.json"]) {
      const refused = list(file);
      expect(refused.exitCode, file).not.toBe(0);
      expect(refused.stdout.toString(), file).toBe("");
      expect(refused.stderr.toString(), file).toContain(
        "::error title=ci-mirror-refused::",
      );
    }
  });

  test("copies immutable platform indexes and records the verified target references", () => {
    const { exitCode, copies, digests, summary, upstreamDigest, cacheDigest } =
      runMirror("success");

    expect(exitCode).toBe(0);
    expect(copies).toEqual([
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

  test("leaves a digest the mirror already holds as it is, without re-tagging it", () => {
    const { exitCode, copies, stdout, digests, upstreamDigest, cacheDigest } =
      runMirror("already-held");

    expect(exitCode).toBe(0);
    expect(stdout).toContain(
      `ghcr.io/stella/ci-mirror/postgres-17@${upstreamDigest} is already mirrored`,
    );
    expect(copies).toEqual([
      [
        `docker.io/library/redis:7@${cacheDigest}`,
        "ghcr.io/stella/ci-mirror/redis-7:7",
      ],
    ]);
    expect(digests).toContain(
      `ghcr.io/stella/ci-mirror/postgres-17@${upstreamDigest}`,
    );
  });

  test("copies main's reviewed pin by digest even after its upstream tag moved", () => {
    const { exitCode, copies, upstreamDigest } =
      runMirror("upstream-tag-moved");

    expect(exitCode).toBe(0);
    expect(copies.at(0)).toEqual([
      `docker.io/library/postgres:17@${upstreamDigest}`,
      "ghcr.io/stella/ci-mirror/postgres-17:17",
    ]);
  });

  test("never moves a mirror tag: a taken tag gets the digest copied untagged", () => {
    const { exitCode, copies, digests, upstreamDigest } =
      runMirror("tag-taken");

    expect(exitCode).toBe(0);
    expect(copies.at(0)).toEqual([
      `docker.io/library/postgres:17@${upstreamDigest}`,
      `ghcr.io/stella/ci-mirror/postgres-17@${upstreamDigest}`,
    ]);
    expect(digests).toContain(
      `ghcr.io/stella/ci-mirror/postgres-17@${upstreamDigest}`,
    );
  });

  test("stops at a failed copy without publishing the next image or recording an unverified digest", () => {
    const { exitCode, copies, commands, digests, summary } =
      runMirror("copy-failure");

    expect(exitCode).not.toBe(0);
    expect(copies).toHaveLength(1);
    expect(commands.flat().some((argument) => argument.includes("redis"))).toBe(
      false,
    );
    expect(digests).toBe("source\treference\n");
    expect(summary).toBe("");
  });

  test("rejects a changed target manifest before recording its digest or copying the next image", () => {
    const { exitCode, copies, digests, summary, stderr } =
      runMirror("digest-mismatch");

    expect(stderr).toContain("Target digest differs from source");
    expect(exitCode).not.toBe(0);
    expect(copies).toHaveLength(1);
    expect(digests).toBe("source\treference\n");
    expect(summary).toBe("");
  });

  test.each(["inventory-failure", "mirror-lookup-failure"] as const)(
    "stops before copying when %s occurs",
    (scenario) => {
      const { exitCode, copies, commands, digests, summary, stderr } =
        runMirror(scenario);

      expect(exitCode).not.toBe(0);
      expect(copies).toEqual([]);
      expect(
        commands.flat().some((argument) => argument.includes("redis")),
      ).toBe(false);
      expect(digests).toBe(
        scenario === "inventory-failure" ? "" : "source\treference\n",
      );
      expect(summary).toBe("");
      if (scenario === "mirror-lookup-failure") {
        expect(stderr).toContain("Cannot resolve");
      }
    },
  );
});

describe("syncing inventory sources after a Dependabot image update", () => {
  const pin = (image: string, fill: string) =>
    `${image}@sha256:${fill.repeat(64)}`;
  const base = {
    valkey: pin("docker.io/valkey/valkey:9.1.3-alpine", "1"),
    postgres: pin("docker.io/library/postgres:18.7", "2"),
    node: pin("docker.io/library/node:26.14.0-slim", "3"),
    "node-26-bookworm": pin(
      "docker.io/library/node:26.13.1-bookworm-slim",
      "4",
    ),
  };
  const inventoryText = (sources: Record<string, string>) =>
    `${JSON.stringify(
      Object.entries(sources).map(([name, source]) => ({ source, name })),
      null,
      2,
    )}\n`;
  // One workflow reaches a Compose file and two Dockerfiles, as CI does.
  const repository = (files: { compose: string; app: string; audit: string }) =>
    fixture({
      ".github/workflows/ci.yml": `
name: CI
on: push
jobs:
  integration:
    runs-on: ubuntu-latest
    steps:
      - run: docker compose -f fixtures/services.yml up -d
      - run: docker build -f fixtures/app.Dockerfile -t local-app:ci .
      - run: docker build -f fixtures/audit.Dockerfile -t local-audit:ci .
`,
      "fixtures/services.yml": files.compose,
      "fixtures/app.Dockerfile": files.app,
      "fixtures/audit.Dockerfile": files.audit,
      [INVENTORY_FILE]: inventoryText(base),
    });
  const compose = (valkey: string, postgres: string) =>
    `services:\n  cache:\n    image: ${valkey.replace("docker.io/", "")}\n  db:\n    image: ${postgres.replace("docker.io/library/", "")}\n`;
  const app = (node: string) =>
    `FROM ${node.replace("docker.io/library/", "")} AS base\nRUN echo ready\nFROM base AS build\nFROM scratch\nCOPY --from=build /app /app\n`;
  const audit = (node: string, postgres: string) =>
    `FROM --platform=$BUILDPLATFORM ${node} AS tools\nFROM ${postgres}\nCOPY --from=tools /usr/local/bin/node /usr/local/bin/node\n`;
  const unchanged = {
    compose: compose(base.valkey, base.postgres),
    app: app(base.node),
    audit: audit(base["node-26-bookworm"], base.postgres),
  };
  const sync = (root: string) =>
    Bun.spawnSync({
      cmd: [
        process.execPath,
        path.join(import.meta.dir, "ci-service-images.ts"),
        "--sync-sources",
        root,
      ],
    });
  const inventory = (root: string) =>
    readFileSync(path.join(root, INVENTORY_FILE), "utf-8");

  test("re-pins a bumped Compose image in place and leaves the file as it was otherwise", async () => {
    const valkey = pin("docker.io/valkey/valkey:9.2.0-alpine", "a");
    const root = repository({
      ...unchanged,
      compose: compose(valkey, base.postgres),
    });

    const result = sync(root);
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe(
      `valkey: ${base.valkey} -> ${valkey}\n`,
    );
    expect(inventory(root)).toBe(inventoryText({ ...base, valkey }));
    // The synced list keeps every name on its repository, so the mirror run
    // admits the new pin before review, like a hand edit.
    expect(
      branchPins(
        inventory(root),
        Object.entries(base).map(([name, source]) => ({ source, name })),
      ),
    ).toEqual({ images: [{ source: valkey, name: "valkey" }], problems: [] });
  });

  test("re-pins a bumped Dockerfile base behind a stage alias without reading the alias as an image", async () => {
    const node = pin("docker.io/library/node:26.15.0-slim", "b");
    const root = repository({ ...unchanged, app: app(node) });

    const { changes, problems } = await syncInventoryFile(root);
    expect(problems).toEqual([]);
    // The other entry of the same repository is still used and stays.
    expect(changes).toEqual([{ name: "node", from: base.node, to: node }]);
    expect(inventory(root)).toBe(inventoryText({ ...base, node }));
    expect(await collectImageReferences(root)).not.toContain(
      "docker.io/library/base",
    );
  });

  test("keeps two pins of one repository on their own entries when both move", async () => {
    const node = pin("docker.io/library/node:26.15.0-slim", "b");
    const bookworm = pin("docker.io/library/node:26.15.0-bookworm-slim", "c");
    const root = repository({
      ...unchanged,
      app: app(node),
      audit: audit(bookworm, base.postgres),
    });

    const { problems } = await syncInventoryFile(root);
    expect(problems).toEqual([]);
    expect(inventory(root)).toBe(
      inventoryText({ ...base, node, "node-26-bookworm": bookworm }),
    );
  });

  test("never re-pins a stale entry of another tag variant of the repository", async () => {
    // The audit image moves to an alpine variant; node-26-bookworm is then
    // unused, but a bookworm entry must not silently copy an alpine image.
    const alpine = pin("docker.io/library/node:26.15.0-alpine", "f");
    const root = repository({
      ...unchanged,
      audit: audit(alpine, base.postgres),
    });

    const result = sync(root);
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout.toString()).toBe("");
    expect(result.stderr.toString()).toContain(
      `::error title=ci-image-sync::${alpine}: no unused ${INVENTORY_FILE} entry of docker.io/library/node has its tag variant (unused: node-26-bookworm)`,
    );
    expect(inventory(root)).toBe(inventoryText(base));
  });

  test("re-pins the only entry of a repository across a tag variant change", async () => {
    const postgres = pin("docker.io/library/postgres:19-trixie", "9");
    const root = repository({
      ...unchanged,
      compose: compose(base.valkey, postgres),
      audit: audit(base["node-26-bookworm"], postgres),
    });

    const { changes, problems } = await syncInventoryFile(root);
    expect(problems).toEqual([]);
    expect(changes).toEqual([
      { name: "postgres", from: base.postgres, to: postgres },
    ]);
  });

  test("never re-pins an entry another reference still uses", async () => {
    // The Compose service moves, the audit image keeps the reviewed pin: one
    // repository now needs two pins, which only a reviewed entry may add.
    const postgres = pin("docker.io/library/postgres:18.8", "d");
    const root = repository({
      ...unchanged,
      compose: compose(base.valkey, postgres),
    });

    const result = sync(root);
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout.toString()).toBe("");
    expect(result.stderr.toString()).toContain(
      `::error title=ci-image-sync::${postgres}: every ${INVENTORY_FILE} entry of docker.io/library/postgres (postgres) is still referenced`,
    );
    expect(inventory(root)).toBe(inventoryText(base));
  });

  test("refuses an image of a repository the inventory does not copy and writes nothing", async () => {
    const root = repository({
      ...unchanged,
      // A valid bump elsewhere in the same update is not written either.
      compose: compose(
        pin("docker.io/valkey/valkey:9.2.0-alpine", "a"),
        base.postgres,
      ),
      app: `${app(base.node)}FROM docker.io/library/redis:8@sha256:${"e".repeat(64)}\n`,
    });

    const result = sync(root);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain(
      `No ${INVENTORY_FILE} entry copies docker.io/library/redis`,
    );
    expect(inventory(root)).toBe(inventoryText(base));
  });

  test("refuses an unpinned image instead of guessing its digest", async () => {
    const root = repository({
      ...unchanged,
      compose: compose("docker.io/valkey/valkey:9.2.0-alpine", base.postgres),
    });

    const { problems } = await syncInventoryFile(root);
    expect(problems).toEqual([
      `docker.io/valkey/valkey:9.2.0-alpine is not pinned to a tag and digest; pin it before syncing ${INVENTORY_FILE}`,
    ]);
    expect(inventory(root)).toBe(inventoryText(base));
  });

  test("changes nothing when every reachable pin is listed, also on a second run", async () => {
    const root = repository(unchanged);

    const first = sync(root);
    expect(first.exitCode).toBe(0);
    expect(first.stdout.toString()).toBe(
      `${INVENTORY_FILE} already lists every reachable pin\n`,
    );
    expect(inventory(root)).toBe(inventoryText(base));

    const valkey = pin("docker.io/valkey/valkey:9.2.0-alpine", "a");
    writeFileSync(
      path.join(root, "fixtures/services.yml"),
      compose(valkey, base.postgres),
    );
    expect(sync(root).exitCode).toBe(0);
    const synced = inventory(root);
    const again = sync(root);
    expect(again.exitCode).toBe(0);
    expect(again.stdout.toString()).toBe(
      `${INVENTORY_FILE} already lists every reachable pin\n`,
    );
    expect(inventory(root)).toBe(synced);
  });

  test("the repository's own inventory is in sync", async () => {
    const root = path.resolve(import.meta.dir, "..");
    expect(
      syncInventorySources(
        readFileSync(path.join(root, INVENTORY_FILE), "utf-8"),
        await collectImageReferences(root),
      ),
    ).toMatchObject({ changes: [], problems: [] });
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
    const { overrides, references } = await planComposeImages({
      text,
      resolve: async () => mirror,
      root,
    });
    expect([...new Set(references.values())]).toEqual([mirror]);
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
      (
        await planComposeImages({
          text,
          resolve: async (reference) => reference,
          root,
        })
      ).overrides,
    ).toEqual({ services: {} });
    expect(
      readFileSync(path.join(root, "docker/postgres/Dockerfile"), "utf-8"),
    ).toBe(`FROM ${image.source}`);
  });

  test("selects named Compose services, resolves their transitive dependencies, and pulls their build bases", async () => {
    const postgres = mirrorImages.find(({ name }) => name === "postgres");
    const redis = mirrorImages.find(({ name }) => name === "redis");
    const valkey = mirrorImages.find(({ name }) => name === "valkey");
    if (postgres === undefined || redis === undefined || valkey === undefined) {
      throw new TypeError("Expected service pins");
    }
    const root = fixture({ Dockerfile: `FROM ${postgres.source}\n` });
    const text = `services:
  initializer:
    image: ${redis.source}
    depends_on:
      database:
        condition: service_healthy
  database:
    build:
      context: .
      dockerfile: Dockerfile
    depends_on: [cache]
  cache:
    image: ${redis.source}
  unrelated:
    image: ${valkey.source}
`;
    const resolve = async (reference: string) =>
      reference === postgres.source
        ? mirrorImageReference(postgres)
        : reference;
    const plan = await planComposeImages({
      text,
      root,
      resolve,
      selected: ["initializer"],
    });
    expect([...new Set(plan.references.values())]).toEqual([
      redis.source,
      mirrorImageReference(postgres),
    ]);
    expect(plan.overrides.services).toEqual({
      database: {
        build: {
          additional_contexts: {
            [postgres.source]: `docker-image://${mirrorImageReference(postgres)}`,
          },
        },
      },
    });
  });

  test.each(["--pull-compose", "--pull-large-inventory"])(
    "%s uses the same pinned upstream reference after a failed mirror pull",
    async (mode) => {
      const valkey = mirrorImages.find(({ name }) => name === "valkey");
      if (valkey === undefined) {
        throw new TypeError("Expected the Valkey pin");
      }
      const mirror = mirrorImageReference(valkey);
      const root = fixture({
        "compose.yml": `services:\n  valkey:\n    image: ${valkey.source}\n`,
        "bin/docker": `#!/bin/bash
case "$1" in
  buildx) exit 0 ;;
  image) exit 1 ;;
  pull)
    printf '%s\\n' "$2" >> "$PULL_EVENTS"
    if [[ "$2" == "${mirror}" ]]; then
      echo 'unexpected status from HEAD request: 503 Service Unavailable' >&2
      exit 1
    fi
    [[ "$2" == "${valkey.source}" ]]
    ;;
  *) exit 2 ;;
esac
`,
      });
      chmodSync(path.join(root, "bin/docker"), 0o755);
      const child = Bun.spawn(
        [
          process.execPath,
          path.join(import.meta.dir, "ci-service-images.ts"),
          mode,
          ...(mode === "--pull-compose" ? ["compose.yml"] : []),
          "valkey",
        ],
        {
          cwd: root,
          env: {
            PATH: `${path.join(root, "bin")}:${process.env["PATH"] ?? ""}`,
            CI_IMAGE_MIRROR_ENABLED: "true",
            // Retry waits are not what these fixtures test.
            CI_IMAGE_PULL_WAIT_SCALE: "0",
            PULL_EVENTS: path.join(root, "pulls"),
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [exit, output, diagnostic] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect(exit, diagnostic).toBe(0);
      if (mode === "--pull-compose") {
        expect(JSON.parse(output)).toEqual({ services: {} });
      } else {
        expect(output).toBe(`VALKEY_IMAGE=${valkey.source}\n`);
      }
      expect(
        readFileSync(path.join(root, "pulls"), "utf-8").trim().split("\n"),
      ).toEqual([mirror, valkey.source]);
    },
  );

  test.each([true, false])(
    "local mirror lookup uses only the staged digest after logout: %s",
    (cached) => {
      const image = mirrorImages.at(0);
      if (!image) {
        throw new TypeError("Image inventory is empty");
      }
      const mirror = mirrorImageReference(image);
      const root = fixture({
        "bin/docker": `#!/bin/bash
echo "$*" >> "$LOOKUPS"
exit ${cached ? "0" : "1"}
`,
      });
      chmodSync(path.join(root, "bin/docker"), 0o755);
      const log = path.join(root, "lookups");
      const result = Bun.spawnSync(
        [
          process.execPath,
          path.join(import.meta.dir, "ci-service-images.ts"),
          "--image",
          image.source,
        ],
        {
          cwd: root,
          env: {
            PATH: `${path.join(root, "bin")}:${process.env["PATH"] ?? ""}`,
            LOOKUPS: log,
            CI_IMAGE_MIRROR_ENABLED: "true",
            CI_IMAGE_MIRROR_LOOKUP: "local",
          },
        },
      );
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      expect(result.stdout.toString().trim()).toBe(
        cached ? mirror : image.source,
      );
      expect(readFileSync(log, "utf-8").trim()).toBe(`image inspect ${mirror}`);
    },
  );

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
            // Retry waits are not what these fixtures test.
            CI_IMAGE_PULL_WAIT_SCALE: "0",
            // Outside merge groups and pull requests a missing digest falls back.
            GITHUB_EVENT_NAME: "push",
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

  test.each(["--pull", "--build"])(
    "%s uses the pinned Dockerfile source after a failed mirror pull",
    async (mode) => {
      const image = mirrorImages.at(0);
      if (!image) {
        throw new TypeError("Image inventory is empty");
      }
      const mirror = mirrorImageReference(image);
      const root = fixture({
        Dockerfile: `FROM ${image.source}`,
        "bin/docker": `#!/bin/bash
case "$1 $2" in
  'buildx imagetools') exit 0 ;;
  'image inspect') exit 1 ;;
  pull\\ *)
    if [[ "$2" == '${mirror}' ]]; then
      echo '503 Service Unavailable' >&2
      exit 1
    fi
    [[ "$2" == '${image.source}' ]]
    ;;
  'buildx build') [[ "$*" == 'buildx build --load .' ]] ;;
  *) exit 2 ;;
esac
`,
      });
      chmodSync(path.join(root, "bin/docker"), 0o755);
      const child = Bun.spawn(
        [
          process.execPath,
          path.join(import.meta.dir, "ci-service-images.ts"),
          mode,
          path.join(root, "Dockerfile"),
          ...(mode === "--build" ? ["--", "."] : []),
        ],
        {
          cwd: root,
          env: {
            PATH: `${path.join(root, "bin")}:${process.env["PATH"] ?? ""}`,
            CI_IMAGE_MIRROR_ENABLED: "true",
            // Retry waits are not what these fixtures test.
            CI_IMAGE_PULL_WAIT_SCALE: "0",
          },
          stderr: "pipe",
        },
      );
      const [exit, diagnostic] = await Promise.all([
        child.exited,
        new Response(child.stderr).text(),
      ]);
      expect(exit, diagnostic).toBe(0);
      expect(diagnostic).toContain(`Pulling pinned image ${mirror}`);
      expect(diagnostic).toContain(`Pulling pinned image ${image.source}`);
    },
  );

  test("a pull alternates the mirror and the source, so an outage of either leaves the other an attempt", async () => {
    const image = mirrorImages.at(0);
    if (!image) {
      throw new TypeError("Image inventory is empty");
    }
    const mirror = mirrorImageReference(image);
    // Both registries fail once; the mirror's second turn succeeds.
    const root = fixture({
      "bin/docker": `#!/bin/bash
case "$1 $2" in
  'image inspect') exit 1 ;;
  pull\\ *)
    echo "$2" >> "$PULL_EVENTS"
    [[ "$(grep -c . "$PULL_EVENTS")" -ge 3 ]] || { echo '503 Service Unavailable' >&2; exit 1; }
    ;;
  *) exit 2 ;;
esac
`,
    });
    chmodSync(path.join(root, "bin/docker"), 0o755);
    const child = Bun.spawn(
      [
        process.execPath,
        path.join(import.meta.dir, "ci-service-images.ts"),
        "--pull-images",
        mirror,
      ],
      {
        cwd: root,
        env: {
          PATH: `${path.join(root, "bin")}:${process.env["PATH"] ?? ""}`,
          PULL_EVENTS: path.join(root, "pulls"),
          CI_IMAGE_PULL_WAIT_SCALE: "0",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [exit, stdout, diagnostic] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(exit, diagnostic).toBe(0);
    expect(readFileSync(path.join(root, "pulls"), "utf-8")).toBe(
      `${mirror}\n${image.source}\n${mirror}\n`,
    );
    expect(stdout).toBe(`${mirror}\n`);
  });

  test.each(["resolved", "pinned"])(
    "%s image falls back to the source after a missing mirror digest",
    async (input) => {
      const image = mirrorImages.at(0);
      if (!image) {
        throw new TypeError("Image inventory is empty");
      }
      const mirror = mirrorImageReference(image);
      const root = fixture({
        "bin/docker": `#!/bin/bash
case "$1 $2" in
  'buildx imagetools') exit 0 ;;
  'image inspect') exit 1 ;;
  pull\\ *)
    echo "$2" >> "$PULL_EVENTS"
    if [[ "$2" == '${mirror}' ]]; then
      echo 'manifest unknown' >&2
      exit 1
    fi
    [[ "$(grep -c . "$PULL_EVENTS")" -ge 3 ]] || { echo '503 Service Unavailable' >&2; exit 1; }
    ;;
  *) exit 2 ;;
esac
`,
      });
      chmodSync(path.join(root, "bin/docker"), 0o755);
      const child = Bun.spawn(
        [
          process.execPath,
          path.join(import.meta.dir, "ci-service-images.ts"),
          "--pull-images",
          input === "resolved" ? mirror : image.source,
        ],
        {
          cwd: root,
          env: {
            PATH: `${path.join(root, "bin")}:${process.env["PATH"] ?? ""}`,
            CI_IMAGE_MIRROR_ENABLED: "true",
            PULL_EVENTS: path.join(root, "pulls"),
            CI_IMAGE_PULL_WAIT_SCALE: "0",
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [exit, stdout, diagnostic] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect(exit, diagnostic).toBe(0);
      expect(readFileSync(path.join(root, "pulls"), "utf-8")).toBe(
        `${mirror}\n${image.source}\n${image.source}\n`,
      );
      expect(stdout).toBe(`${image.source}\n`);
    },
  );

  test("the wait scale accepts only a fraction, so it cannot lengthen a schedule", async () => {
    const image = mirrorImages.at(0);
    if (!image) {
      throw new TypeError("Image inventory is empty");
    }
    const root = fixture({ "bin/docker": "#!/bin/bash\nexit 1\n" });
    chmodSync(path.join(root, "bin/docker"), 0o755);
    const child = Bun.spawn(
      [
        process.execPath,
        path.join(import.meta.dir, "ci-service-images.ts"),
        "--pull-images",
        mirrorImageReference(image),
      ],
      {
        cwd: root,
        env: {
          PATH: `${path.join(root, "bin")}:${process.env["PATH"] ?? ""}`,
          CI_IMAGE_PULL_WAIT_SCALE: "2",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [exit, diagnostic] = await Promise.all([
      child.exited,
      new Response(child.stderr).text(),
    ]);
    expect(exit).not.toBe(0);
    expect(diagnostic).toContain(
      "CI_IMAGE_PULL_WAIT_SCALE must be a number from 0 to 1, got '2'",
    );
  });
});

describe("lookups at run time", () => {
  test("a lookup falls back to the pinned source when the mirror lacks the digest", () => {
    const pinned = mirrorImages.at(0);
    if (!pinned) {
      throw new TypeError("Image inventory is empty");
    }
    const root = fixture({
      "bin/docker": '#!/bin/bash\necho "ERROR: x: not found" >&2\nexit 1\n',
    });
    chmodSync(path.join(root, "bin/docker"), 0o755);
    const result = Bun.spawnSync({
      cmd: [
        process.execPath,
        path.join(import.meta.dir, "ci-service-images.ts"),
        "--image",
        pinned.source,
      ],
      env: {
        PATH: `${path.join(root, "bin")}:${process.env["PATH"] ?? ""}`,
        CI_IMAGE_MIRROR_ENABLED: "true",
        // Retry waits are not what these fixtures test.
        CI_IMAGE_PULL_WAIT_SCALE: "0",
        GITHUB_EVENT_NAME: "merge_group",
        GITHUB_JOB: "e2e",
      },
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe(`${pinned.source}\n`);
    const stderr = result.stderr.toString();
    expect(stderr).toContain("::warning title=ci-mirror-fallback::");
    expect(stderr).toContain('"job":"e2e"');
    expect(stderr).toContain('"decision":"fallback"');
  });

  test("an unlisted reference passes through with its own log line", () => {
    const elsewhere = `docker.io/library/example:1@sha256:${"9".repeat(64)}`;
    const result = Bun.spawnSync({
      cmd: [
        process.execPath,
        path.join(import.meta.dir, "ci-service-images.ts"),
        "--image",
        elsewhere,
      ],
      env: {
        PATH: process.env["PATH"] ?? "",
        CI_IMAGE_MIRROR_ENABLED: "true",
        // Retry waits are not what these fixtures test.
        CI_IMAGE_PULL_WAIT_SCALE: "0",
      },
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe(`${elsewhere}\n`);
    expect(result.stderr.toString()).toContain('"decision":"not-in-inventory"');
  });

  test("the summary counts each job's lookups and the images that fell back", () => {
    const line = (
      job: string,
      image: string,
      decision: Parameters<typeof lookupLine>[0]["decision"],
    ) => lookupLine({ workflow: "ci.yml", job, image, decision });
    // Lines as `gh run view --log` prints them: job, step, timestamp, text.
    const runLog = [
      `e2e\tStart stack\t2026-12-01T00:00:00Z ${line("e2e", "postgres", "mirror")}`,
      `e2e\tStart stack\t2026-12-01T00:00:01Z ${line("e2e", "redis", "fallback")}`,
      // A line claiming another job counts for the job the log names.
      `e2e\tRun tests\t2026-12-01T00:00:02Z ${line("plan", "redis", "fallback")}`,
      `plan\tResolve\t2026-12-01T00:00:03Z ${line("plan", "other", "not-in-inventory")}`,
      // Without a job column, the job is only claimed.
      line("deploy", "node", "mirror"),
      "unrelated line",
      "ci-mirror-lookup {not json",
      'x ci-mirror-lookup {"job":"e2e","image":"postgres","decision":"unknown"}',
    ].join("\n");
    const summary = summarizeLookups(runLog);
    expect(Object.fromEntries(summary.jobs)).toEqual({
      e2e: { mirror: 1, fallback: 2, disabled: 0, "not-in-inventory": 0 },
      plan: { mirror: 0, fallback: 0, disabled: 0, "not-in-inventory": 1 },
      "deploy (claimed)": {
        mirror: 1,
        fallback: 0,
        disabled: 0,
        "not-in-inventory": 0,
      },
    });
    expect(Object.fromEntries(summary.fallbacks)).toEqual({ redis: 2 });
    const rendered = formatSummary(summary);
    expect(rendered).toStartWith(
      "Counts as claimed by the run's own log lines.",
    );
    expect(rendered).toContain("| e2e | 1 | 2 | 0 | 0 |");
    expect(rendered).toContain("- 2 × redis");
  });

  test("the summary escapes claimed text before rendering it", () => {
    for (const hostile of [
      "a|b",
      "line\nbreak",
      "`code`",
      "<b>x</b>",
      "\u001b[31mred",
      "[link](https://example.com)",
    ]) {
      const rendered = escapeField(hostile);
      expect(rendered, hostile).not.toMatch(/(?<!\\)[|`<>[\]]/u);
      expect(rendered.includes("\n"), hostile).toBe(false);
      expect(rendered.includes("\u001b"), hostile).toBe(false);
    }
    const injected = lookupLine({
      workflow: "ci.yml",
      job: "x\n| injected | 9 | 9 | 9 | 9 |",
      image: "img",
      decision: "fallback",
    });
    const rendered = formatSummary(summarizeLookups(injected));
    expect(
      rendered.split("\n").filter((row) => row.startsWith("|")),
    ).toHaveLength(3);
  });
});

describe("pinned image pull policy", () => {
  test("an ended pull says how many layers were downloaded and unpacked", async () => {
    expect(
      describePullProgress(
        [
          "18.7: Pulling from library/postgres",
          "aaaaaaaaaaaa: Pulling fs layer",
          "bbbbbbbbbbbb: Already exists",
          "cccccccccccc: Pulling fs layer",
          "dddddddddddd: Waiting",
          "aaaaaaaaaaaa: Verifying Checksum",
          "aaaaaaaaaaaa: Download complete",
          "cccccccccccc: Download complete",
          "cccccccccccc: Pull complete",
        ].join("\n"),
      ),
    ).toBe("3 of 4 layers downloaded, 2 unpacked");
    for (const unreadable of ["", "18.7: Pulling from", "\u0000{"]) {
      expect(describePullProgress(unreadable)).toBe("no layer list yet");
    }
  });

  test.each([
    [
      "is ended",
      "echo 'aaaaaaaaaaaa: Download complete'; exec sleep 30",
      "timeout",
      "Pull of example ended after 1 s: 1 of 1 layers downloaded, 0 unpacked\n",
    ],
    [
      "is ended before any line",
      "exec sleep 30",
      "timeout",
      "Pull of example ended after 1 s: no layer list yet\n",
    ],
    [
      "fails by itself",
      "echo 'manifest unknown' >&2; exit 1",
      "manifest-unknown",
      "",
    ],
    ["succeeds", "echo 'aaaaaaaaaaaa: Pull complete'", "pulled", ""],
  ])("a pull that %s keeps its outcome", async (_label, body, kind, line) => {
    const root = fixture({ "bin/docker": `#!/bin/bash\n${body}\n` });
    chmodSync(path.join(root, "bin/docker"), 0o755);
    const module = path.join(import.meta.dir, "ci-service-images.ts");
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `const { pullOnce } = await import(${JSON.stringify(module)}); console.log(JSON.stringify(await pullOnce("example", 1000)));`,
      ],
      {
        cwd: root,
        env: {
          PATH: `${path.join(root, "bin")}:${process.env["PATH"] ?? ""}`,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [output, detail] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(JSON.parse(output)).toEqual({ kind });
    expect(detail).toBe(line);
  });

  const ambiguous =
    "Error response from daemon: failed to resolve reference: not found";
  const missing = "Error response from daemon: manifest unknown";
  const unavailable =
    "unexpected status from HEAD request: 503 Service Unavailable";

  test("retries an ambiguous not-found and a registry outage, each attempt longer than the last", async () => {
    const attempts: number[] = [];
    const waits: number[] = [];
    const errors = [ambiguous, unavailable];
    const result = await pullPinnedImage(
      async (timeout) => {
        attempts.push(timeout);
        const failure = errors.shift();
        return failure === undefined
          ? { kind: "pulled" }
          : classifyPullFailure(failure);
      },
      async (delay) => {
        waits.push(delay);
      },
    );
    expect(result).toEqual({ kind: "pulled" });
    expect(attempts).toEqual([...IMAGE_PULL_SCHEDULE.attemptTimeoutsMs]);
    expect(waits).toEqual([...IMAGE_PULL_SCHEDULE.backoffMs]);
  });

  test.each([
    ["service", IMAGE_PULL_SCHEDULE],
    ["large", LARGE_IMAGE_PULL_SCHEDULE],
  ] as const)(
    "a %s pull that keeps timing out runs every attempt, each longer, then stops",
    async (_label, schedule) => {
      const attempts: number[] = [];
      const waits: number[] = [];
      const result = await pullPinnedImage(
        async (timeout) => {
          attempts.push(timeout);
          return { kind: "timeout" };
        },
        async (delay) => {
          waits.push(delay);
        },
        schedule,
      );
      expect(result).toEqual({
        kind: "registry-unavailable",
        lastFailure: "timeout",
      });
      expect(attempts).toEqual([...schedule.attemptTimeoutsMs]);
      expect(waits).toEqual([...schedule.backoffMs]);
      expect(attempts.length).toBeGreaterThan(2);
      expect(
        attempts.every((ms, index) => ms > (attempts[index - 1] ?? 0)),
      ).toBe(true);
    },
  );

  test("refuses a schedule whose waits do not sit between its attempts", async () => {
    // Read as a value: this file runs before the dependency install, so it
    // uses no test helper package.
    const error = await pullPinnedImage(
      async () => ({ kind: "pulled" }),
      async () => {},
      { attemptTimeoutsMs: [1000, 2000], backoffMs: [] },
    )
      .then(() => undefined)
      .catch((error_: unknown) => error_);
    expect(String(error)).toContain(
      "A pull schedule waits once between each pair of attempts",
    );
  });

  const cases = [
    [[missing, missing, missing], { kind: "digest-missing" }],
    [[unavailable, missing, missing], { kind: "digest-missing" }],
    [
      [missing, unavailable, missing],
      { kind: "registry-unavailable", lastFailure: "manifest-unknown" },
    ],
    [
      [ambiguous, ambiguous, ambiguous],
      { kind: "registry-unavailable", lastFailure: "not-found" },
    ],
    [
      [unavailable, unavailable, unavailable],
      { kind: "registry-unavailable", lastFailure: "unavailable" },
    ],
    [
      Array.from({ length: 3 }, () => "403 Forbidden: denied"),
      { kind: "registry-authentication" },
    ],
  ] satisfies [string[], Awaited<ReturnType<typeof pullPinnedImage>>][];
  test.each(cases)(
    "types failures after retries (%j)",
    async (errors, expected) => {
      const pending = [...errors];
      const result = await pullPinnedImage(
        async () => {
          const error = pending.shift();
          expect(error).toBeDefined();
          return classifyPullFailure(error ?? "");
        },
        async () => {},
      );
      expect(pending).toEqual([]);
      expect(result).toEqual(expected);
    },
  );

  test("classifies an explicit rate limit and gives 503 precedence over a stale manifest message", () => {
    expect(
      classifyPullFailure(
        "toomanyrequests: You have reached your pull rate limit",
      ),
    ).toEqual({ kind: "rate-limited" });
    expect(
      classifyPullFailure("503 Service Unavailable: manifest unknown"),
    ).toEqual({ kind: "unavailable" });
  });
});

test("the private OCR pin is pulled once and passed to BuildKit as local files", async () => {
  const root = fixture({
    "apps/api/Dockerfile": "FROM scratch AS ocr-models",
    "bin/docker": `#!/bin/bash
case "$1" in
  image) exit 1 ;;
  pull) printf '%s\\n' "$2" > "$RUNNER_TEMP/pulled-image" ;;
  create)
    test "$2" = "--pull=never" || exit 2
    test "$3" = "$(cat "$RUNNER_TEMP/pulled-image")" || exit 2
    echo "${"a".repeat(64)}"
    ;;
  cp) echo model > "$3/model.onnx"; touch "$3/.dockerenv" ;;
  rm) touch "$RUNNER_TEMP/container-removed" ;;
  buildx)
    test "$2" = build || exit 2
    test "$4" = "--build-context" || exit 2
    context=\${5#ocr-models=}
    test "$(cat "$context/model.onnx")" = model || exit 2
    test ! -e "$context/.dockerenv" || exit 2
    printf '%s\\n' "$context" > "$RUNNER_TEMP/build-context"
    ;;
  *) exit 2 ;;
esac
`,
  });
  chmodSync(path.join(root, "bin/docker"), 0o755);
  const child = Bun.spawn(
    [
      process.execPath,
      path.join(import.meta.dir, "ci-service-images.ts"),
      "--build",
      "apps/api/Dockerfile",
      "--",
      ".",
    ],
    {
      cwd: root,
      env: {
        ...process.env,
        PATH: `${path.join(root, "bin")}:${process.env["PATH"] ?? ""}`,
        RUNNER_TEMP: root,
        CI_IMAGE_MIRROR_ENABLED: "true",
        // Retry waits are not what these fixtures test.
        CI_IMAGE_PULL_WAIT_SCALE: "0",
      },
    },
  );
  expect(await child.exited).toBe(0);
  expect(readFileSync(path.join(root, "pulled-image"), "utf-8").trim()).toMatch(
    /^ghcr\.io\/stella\/ocr-models@sha256:[a-f0-9]{64}$/u,
  );
  const directory = readFileSync(
    path.join(root, "build-context"),
    "utf-8",
  ).trim();
  expect(directory).toStartWith(path.join(root, "stella-ocr-models-"));
  expect(existsSync(directory)).toBe(false);
  expect(existsSync(path.join(root, "container-removed"))).toBe(true);
});

test("local smoke prepares tag and digest overrides before starting containers", async () => {
  const pinned = mirrorImages.find(({ name }) => name === "redis")?.source;
  if (pinned === undefined) {
    throw new TypeError("Expected the Redis pin");
  }
  const root = fixture({
    "bin/docker": `#!/bin/bash
case "$1 $2" in
  'image inspect') [[ "$3" == '--format' ]] && echo 'sha256:api' ;;
  pull\\ *) printf '%s\\n' "$2" >> "$PULL_EVENTS" ;;
  'network create') exit 0 ;;
  'create --pull=never')
    [[ " $* " == *' postgres:16 '* ]] || exit 1
    echo 'fixture stopped at startup' >&2
    exit 42
    ;;
  *) exit 1 ;;
esac
`,
  });
  chmodSync(path.join(root, "bin/docker"), 0o755);
  const env = {
    ...process.env,
    PATH: `${path.join(root, "bin")}:${path.dirname(process.execPath)}:${process.env["PATH"] ?? ""}`,
    CI: "",
    POSTGRES_IMAGE: "postgres:16",
    REDIS_IMAGE: pinned,
    PULL_EVENTS: path.join(root, "pulls"),
  };
  const child = Bun.spawn(
    ["bash", path.join(import.meta.dir, "smoke-api-image.sh"), "api:smoke"],
    { cwd: root, env, stderr: "pipe" },
  );
  const [exit, diagnostic] = await Promise.all([
    child.exited,
    new Response(child.stderr).text(),
  ]);
  expect(exit, diagnostic).toBe(42);
  expect(diagnostic).toContain("fixture stopped at startup");
  expect(
    readFileSync(path.join(root, "pulls"), "utf-8")
      .trim()
      .split("\n")
      .toSorted(),
  ).toEqual([pinned, "postgres:16"]);
  const ci = Bun.spawnSync(
    [
      process.execPath,
      path.join(import.meta.dir, "ci-service-images.ts"),
      "--pull-local-images",
      "postgres:16",
    ],
    { cwd: root, env: { ...env, CI: "true" } },
  );
  expect(ci.exitCode).toBe(1);
  expect(ci.stderr.toString()).toContain("only outside CI");
});

// timeout: the CLI test exercises the production retry backoff before reporting a missing digest.
test.each(["healthy", "unhealthy", "missing-digest", "upstream-fallback"])(
  "provisions pre-pulled Compose services and publishes IDs only after readiness (%s)",
  async (state) => {
    const postgresPin = mirrorImages.find(({ name }) => name === "postgres");
    const redis = mirrorImages.find(({ name }) => name === "redis")?.source;
    if (postgresPin === undefined || redis === undefined) {
      throw new TypeError("Expected service pins");
    }
    const postgres = postgresPin.source;
    const postgresMirror = mirrorImageReference(postgresPin);
    const postgresInput =
      state === "upstream-fallback" ? postgresMirror : postgres;
    const root = fixture({
      "bin/docker": `#!/bin/bash
set -euo pipefail
case "$1" in
  image) exit 1 ;;
  pull)
    printf 'pull %s\\n' "$2" >> "$SERVICE_FIXTURE/events"
    if [[ "$2" == '${postgresMirror}' ]]; then
      echo '503 Service Unavailable' >&2
      exit 1
    fi
    if [[ "$SERVICE_STATE" == missing-digest && "$2" == "$REDIS_IMAGE" ]]; then
      echo 'Error response from daemon: manifest unknown' >&2
      exit 1
    fi
    ;;
  compose)
    [[ "$2" == -f && "$3" == */.github/ci-test-services.yml ]]
    shift 3
    case "$1" in
      up)
        [[ "$*" == "up --pull never --wait --wait-timeout 60 postgres postgres-clean redis" ]]
        [[ "$POSTGRES_IMAGE" == '${postgres}' && "$POSTGRES_CLEAN_IMAGE" == '${postgres}' ]]
        printf 'start\\n' >> "$SERVICE_FIXTURE/events"
        [[ "$SERVICE_STATE" != unhealthy ]]
        ;;
      ps)
        [[ "$2 $3" == "--quiet --no-trunc" ]]
        case "$4" in
          postgres) echo "${"a".repeat(64)}" ;;
          postgres-clean) echo "${"b".repeat(64)}" ;;
          redis) echo "${"c".repeat(64)}" ;;
          *) exit 2 ;;
        esac
        ;;
      *) exit 2 ;;
    esac
    ;;
  *) exit 2 ;;
esac
`,
      events: "",
      output: "",
    });
    chmodSync(path.join(root, "bin/docker"), 0o755);
    const child = Bun.spawn(
      ["bash", path.join(import.meta.dir, "ci/start-service-containers.sh")],
      {
        cwd: root,
        env: {
          PATH: `${path.join(root, "bin")}:${path.dirname(process.execPath)}:${process.env["PATH"] ?? ""}`,
          SERVICE_FIXTURE: root,
          SERVICE_STATE: state,
          POSTGRES_IMAGE: postgresInput,
          POSTGRES_CLEAN_IMAGE: postgresInput,
          REDIS_IMAGE: redis,
          GITHUB_OUTPUT: path.join(root, "output"),
          // Retry waits are not what this fixture tests.
          CI_IMAGE_PULL_WAIT_SCALE: "0",
        },
        stderr: "pipe",
      },
    );
    const [exit, diagnostic] = await Promise.all([
      child.exited,
      new Response(child.stderr).text(),
    ]);
    const events = readFileSync(path.join(root, "events"), "utf-8")
      .trim()
      .split("\n");
    const output = readFileSync(path.join(root, "output"), "utf-8");
    expect(events.filter((event) => event === `pull ${postgres}`)).toHaveLength(
      1,
    );
    if (state === "upstream-fallback") {
      expect(
        events.filter((event) => event === `pull ${postgresMirror}`),
      ).toHaveLength(1);
    }
    expect(events.filter((event) => event === `pull ${redis}`)).toHaveLength(
      state === "missing-digest" ? 3 : 1,
    );
    if (state === "missing-digest") {
      expect(exit).toBe(1);
      expect(diagnostic).toContain("title=digest-missing");
      expect(events).not.toContain("start");
      expect(output).toBe("");
    } else if (state === "unhealthy") {
      expect(exit).toBe(1);
      expect(events.at(-1)).toBe("start");
      expect(output).toBe("");
    } else {
      expect(exit, diagnostic).toBe(0);
      expect(events.at(-1)).toBe("start");
      expect(output).toBe(
        `postgres=${"a".repeat(64)}\npostgres_image=${postgres}\npostgres-clean=${"b".repeat(64)}\npostgres-clean_image=${postgres}\nredis=${"c".repeat(64)}\nredis_image=${redis}\n`,
      );
    }
  },
  20_000,
);
