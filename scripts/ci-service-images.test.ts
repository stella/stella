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

import { discoverMirrorCallers } from "./ci-mirror-callers";
import callerTable from "./ci-mirror-callers.json" with { type: "json" };
import {
  BRANCH_PIN_LIMITS,
  branchPins,
  collectImageReferences,
  compareCiMirrorReferences,
  compareMirrorImages,
  compareProductMirrorReferences,
  composeImageOverrides,
  disabledMirror,
  dockerfileImages,
  eventBaseSha,
  fallbackPolicy,
  inspectMirror,
  mirrorFallback,
  mirrorImageReference,
  mirrorLoginPresent,
  mirrorRequired,
  newImageFamily,
  repositoryIdentity,
  resolveImageReference,
  validateInventory,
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

  test("only a merge group requires the mirror", () => {
    expect(mirrorRequired("merge_group")).toBe(true);
    for (const eventName of [
      "pull_request",
      "push",
      "schedule",
      "workflow_dispatch",
      undefined,
    ]) {
      expect(mirrorRequired(eventName), String(eventName)).toBe(false);
    }
  });

  test("a merge group fails closed on every failure and other runs fall back", () => {
    const absent = { state: "absent" as const, detail: "not found" };
    const unreachable = { state: "unreachable" as const, detail: "denied" };
    const missing = mirrorFallback({
      reference,
      lookup: absent,
      required: true,
    });
    expect(missing.fail).toBe(true);
    expect(missing.message).toStartWith("::error title=ci-mirror-missing::");
    expect(missing.message).toContain(
      "gh workflow run mirror-ci-service-images.yml -R stella/stella --ref main -f pins-ref=<pull request branch>",
    );
    const failed = mirrorFallback({
      reference,
      lookup: unreachable,
      required: true,
    });
    expect(failed.fail).toBe(true);
    expect(failed.message).toStartWith("::error title=ci-mirror-unreachable::");
    expect(failed.message).toContain("denied");
    const disabled = disabledMirror({ reference, required: true });
    expect(disabled.fail).toBe(true);
    expect(disabled.message).toStartWith("::error title=ci-mirror-disabled::");
    for (const fallback of [
      mirrorFallback({ reference, lookup: absent, required: false }),
      mirrorFallback({ reference, lookup: unreachable, required: false }),
      disabledMirror({ reference, required: false }),
    ]) {
      expect(fallback.fail).toBe(false);
      expect(fallback.message).toStartWith(
        "::warning title=ci-mirror-fallback::",
      );
      expect(fallback.message).not.toContain("\n");
    }
  });

  test("a disabled mirror is reported for every mirrored image", async () => {
    const image = mirrorImages.at(0);
    if (!image) {
      throw new TypeError("Image inventory is empty");
    }
    const reported: string[] = [];
    expect(
      await resolveImageReference({
        reference: image.source,
        enabled: false,
        available: async () => {
          throw new TypeError("A disabled mirror is not queried");
        },
        disabled: (mirror) => {
          reported.push(mirror);
        },
      }),
    ).toBe(image.source);
    expect(reported).toEqual([mirrorImageReference(image)]);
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
      expect(newImageFamily({ name: "database", source }, base), source).toBe(
        false,
      );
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

  test("no resolution mode runs through an invalid pin list", () => {
    const root = fixture({
      "scripts/ci-service-images.json": JSON.stringify([
        {
          source: `index.docker.io/library/postgres:18@${digest}`,
          name: "database",
        },
      ]),
      Dockerfile: `FROM index.docker.io/library/postgres:18@${digest}\n`,
      "compose.yml": `services:\n  db:\n    image: index.docker.io/library/postgres:18@${digest}\n`,
    });
    copyFileSync(
      path.join(import.meta.dir, "ci-service-images.ts"),
      path.join(root, "scripts/ci-service-images.ts"),
    );
    symlinkSync(
      path.join(import.meta.dir, "../packages"),
      path.join(root, "packages"),
    );
    for (const args of [
      ["--image", `index.docker.io/library/postgres:18@${digest}`],
      ["--resolve"],
      ["--compose", path.join(root, "compose.yml")],
      ["--build-contexts", path.join(root, "Dockerfile")],
    ]) {
      const result = Bun.spawnSync({
        cmd: [
          process.execPath,
          path.join(root, "scripts/ci-service-images.ts"),
          ...args,
        ],
        env: { ...process.env, CI_IMAGE_MIRROR_ENABLED: "false" },
      });
      expect(result.exitCode, args.join(" ")).not.toBe(0);
      expect(result.stdout.toString(), args.join(" ")).toBe("");
      expect(result.stderr.toString(), args.join(" ")).toContain(
        "ci-mirror-inventory",
      );
    }
  });
});

describe("merge-group fallback by declared upstream", () => {
  const digest = `sha256:${"1".repeat(64)}`;
  const hub = {
    source: `docker.io/library/postgres:18@${digest}`,
    name: "postgres",
    upstream: "docker-hub",
  };
  const base = [hub];

  test("a merge group fails only for undeclared entries and authenticated Docker Hub lookups", () => {
    const policy = (
      image: Parameters<typeof fallbackPolicy>[0]["image"],
      options: { required?: boolean; loginPresent?: boolean } = {},
    ) =>
      fallbackPolicy({
        image,
        required: options.required ?? true,
        loginPresent: options.loginPresent ?? true,
        base,
      });
    expect(policy(hub)).toBe("fail");
    expect(policy(hub, { loginPresent: false })).toBe(
      "unauthenticated-fallback",
    );
    expect(policy(hub, { required: false })).toBe("fallback");
    expect(policy(undefined)).toBe("fail");
    // No declaration: no exception, not even for a new family or host.
    for (const source of [
      hub.source,
      `docker.io/library/mysql:9@${digest}`,
      `registry.example.com/team/tool:1@${digest}`,
    ]) {
      for (const loginPresent of [true, false]) {
        expect(
          policy({ source, name: "image" }, { loginPresent }),
          source,
        ).toBe("fail");
      }
    }
    for (const [upstream, source] of [
      ["mcr", `mcr.microsoft.com/playwright:v1-noble@${digest}`],
      ["ghcr", `ghcr.io/stella/quickwit:main@${digest}`],
    ] as const) {
      expect(policy({ source, name: upstream, upstream })).toBe(
        "upstream-fallback",
      );
    }
    expect(
      policy({
        source: `docker.io/library/mysql:9@${digest}`,
        name: "mysql",
        upstream: "docker-hub",
      }),
    ).toBe("new-family");
  });

  test("a mirror login is read from the Docker configuration", () => {
    expect(mirrorLoginPresent({ auths: { "ghcr.io": {} } })).toBe(true);
    expect(
      mirrorLoginPresent({ auths: { "https://ghcr.io": { auth: "x" } } }),
    ).toBe(true);
    expect(mirrorLoginPresent({ credHelpers: { "ghcr.io": "gh" } })).toBe(true);
    for (const config of [
      undefined,
      {},
      { auths: {} },
      { auths: { "docker.io": {} } },
      { credsStore: "desktop" },
      "ghcr.io",
    ]) {
      expect(mirrorLoginPresent(config), JSON.stringify(config)).toBe(false);
    }
  });

  test("a declared upstream must match the source's registry", () => {
    for (const [source, upstream] of [
      [`docker.io/library/postgres:18@${digest}`, "mcr"],
      [`mcr.microsoft.com/playwright:v1-noble@${digest}`, "docker-hub"],
      [`ghcr.io/stella/quickwit:main@${digest}`, "docker-hub"],
      [`docker.io/library/postgres:18@${digest}`, "quay"],
    ] as const) {
      expect(
        validateInventory([{ source, name: "image", upstream }]).join("\n"),
        `${source} ${upstream}`,
      ).toContain("is not from its declared upstream");
    }
    expect(validateInventory(mirrorImages)).toEqual([]);
    expect(
      mirrorImages.every(({ upstream }) => typeof upstream === "string"),
    ).toBe(true);
  });

  // timeout: the resolver retries an authorization failure after 2 s and 5 s.
  test("a merge group pulls a non-Docker-Hub image from its pinned upstream when the mirror refuses it", () => {
    const pinned = mirrorImages.find(({ upstream }) => upstream === "mcr");
    if (!pinned) {
      throw new TypeError("An mcr entry is required");
    }
    const root = fixture({
      "event.json": JSON.stringify({
        merge_group: { base_sha: "0".repeat(40) },
      }),
      "bin/docker": `#!/bin/bash\necho "ERROR: failed to authorize: failed to fetch anonymous token: unexpected status: 403 Forbidden" >&2\nexit 1\n`,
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
        GITHUB_EVENT_NAME: "merge_group",
        GITHUB_EVENT_PATH: path.join(root, "event.json"),
        DOCKER_CONFIG: root,
      },
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe(`${pinned.source}\n`);
    expect(result.stderr.toString()).toContain("ci-mirror-upstream-fallback");
  }, 30_000);
});

describe("new image families", () => {
  const base = [
    {
      source: `docker.io/library/postgres:18@sha256:${"1".repeat(64)}`,
      name: "postgres",
    },
  ];
  const image = (name: string, repository: string) => ({
    name,
    source: `${repository}:1@sha256:${"9".repeat(64)}`,
  });

  test("a merge group fails closed for a Docker Hub image its base has only when logged in to the mirror", () => {
    const pinned = mirrorImages.find(
      ({ upstream }) => upstream === "docker-hub",
    );
    if (!pinned) {
      throw new TypeError("A Docker Hub entry is required");
    }
    const repositoryRoot = path.join(import.meta.dir, "..");
    const head = Bun.spawnSync({
      cmd: ["git", "rev-parse", "HEAD"],
      cwd: repositoryRoot,
    })
      .stdout.toString()
      .trim();
    const run = (loggedIn: boolean) => {
      const root = fixture({
        "event.json": JSON.stringify({ merge_group: { base_sha: head } }),
        "bin/docker": `#!/bin/bash\necho "ERROR: $4: not found" >&2\nexit 1\n`,
        "config.json": JSON.stringify(
          loggedIn ? { auths: { "ghcr.io": {} } } : { auths: {} },
        ),
      });
      chmodSync(path.join(root, "bin/docker"), 0o755);
      return Bun.spawnSync({
        cmd: [
          process.execPath,
          path.join(import.meta.dir, "ci-service-images.ts"),
          "--image",
          pinned.source,
        ],
        cwd: repositoryRoot,
        env: {
          PATH: `${path.join(root, "bin")}:${process.env["PATH"] ?? ""}`,
          CI_IMAGE_MIRROR_ENABLED: "true",
          GITHUB_EVENT_NAME: "merge_group",
          GITHUB_EVENT_PATH: path.join(root, "event.json"),
          GITHUB_REPOSITORY: "stella/stella",
          DOCKER_CONFIG: root,
        },
      });
    };
    const authenticated = run(true);
    expect(authenticated.exitCode).not.toBe(0);
    expect(authenticated.stdout.toString()).toBe("");
    expect(authenticated.stderr.toString()).toContain("ci-mirror-missing");
    expect(authenticated.stderr.toString()).toContain('"decision":"fail"');
    // Without a login the lookup proves nothing: the pinned source is used.
    const anonymous = run(false);
    expect(anonymous.exitCode).toBe(0);
    expect(anonymous.stdout.toString()).toBe(`${pinned.source}\n`);
    expect(anonymous.stderr.toString()).toContain(
      "ci-mirror-unauthenticated-fallback",
    );
  });

  test("only a name and repository the base has neither of may skip the mirror", () => {
    expect(
      newImageFamily(image("mysql", "docker.io/library/mysql"), base),
    ).toBe(true);
    // Renaming an image the base mirrors stays fail-closed.
    expect(
      newImageFamily(image("database", "docker.io/library/postgres"), base),
    ).toBe(false);
    // A new digest or another repository under a base name stays fail-closed.
    expect(
      newImageFamily(image("postgres", "docker.io/library/postgres"), base),
    ).toBe(false);
    expect(newImageFamily(image("postgres", "attacker.example/x"), base)).toBe(
      false,
    );
    // Without the base list nothing skips the mirror.
    expect(
      newImageFamily(image("mysql", "docker.io/library/mysql"), undefined),
    ).toBe(false);
  });

  test("the base list comes from the base commit GitHub records for the run", () => {
    const baseSha = "b".repeat(40);
    const head = "c".repeat(40);
    expect(
      eventBaseSha("pull_request", {
        pull_request: { base: { sha: baseSha }, head: { sha: head } },
      }),
    ).toBe(baseSha);
    expect(
      eventBaseSha("merge_group", {
        merge_group: { base_sha: baseSha, head_sha: head },
      }),
    ).toBe(baseSha);
    for (const [eventName, event] of [
      ["pull_request", { pull_request: { head: { sha: head } } }],
      ["pull_request", { pull_request: { base: { sha: "main" } } }],
      ["merge_group", { merge_group: { head_sha: head } }],
      ["push", { before: baseSha, after: head }],
      ["pull_request", undefined],
    ] as const) {
      expect(eventBaseSha(eventName, event), eventName).toBeUndefined();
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
  | "upstream-lookup-failure"
  | "invalid-upstream-digest"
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
  if (scenario === "upstream-lookup-failure") {
    answers.push(["docker.io/library/postgres:17", "error"]);
  }
  if (scenario === "invalid-upstream-digest") {
    answers.push(["docker.io/library/postgres:17", "not-a-digest"]);
  }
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
  top?: unknown;
  child?: unknown;
};

const runUnreviewedMirror = ({ maxBytes, top, child }: RegistryShape) => {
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
    # The mirror holds nothing until a copy; the upstream tag names the pin.
    if [[ "$2" == ghcr.io/* && ! -f "$MIRROR_ROOT/copied" ]]; then
      echo "MANIFEST_UNKNOWN: manifest unknown" >&2
      exit 1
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
  const log = path.join(root, "commands.tsv");
  writeFileSync(log, "");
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
      MIRROR_COMMAND_LOG: log,
      MIRROR_ROOT: root,
      CI_MIRROR_MAX_NEW_BYTES: maxBytes,
      GITHUB_STEP_SUMMARY: path.join(root, "summary.md"),
    },
  });
  const commands = readFileSync(log, "utf-8")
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

  test("refuse images above the size limit before copying anything", () => {
    const { exitCode, stderr, copied } = runUnreviewedMirror({
      maxBytes: "1599",
    });
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("::error title=ci-mirror-refused::");
    expect(stderr).toContain("at most 1599");
    expect(copied).toBe(false);
  });

  // timeout: fifteen runs of the publisher script, each in its own shell.
  test("refuse a manifest whose content could escape the measurement", () => {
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
    for (const [label, shape] of cases) {
      const { exitCode, copied } = runUnreviewedMirror(shape);
      expect(exitCode, label).not.toBe(0);
      expect(copied, label).toBe(false);
    }
  }, 30_000);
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

  test("refuses a pin whose upstream tag now names another digest", () => {
    const { exitCode, copies, stderr, otherDigest } =
      runMirror("upstream-tag-moved");

    expect(exitCode).not.toBe(0);
    expect(copies).toEqual([]);
    expect(stderr).toContain("::error title=ci-mirror-refused::");
    expect(stderr).toContain(
      `docker.io/library/postgres:17 names ${otherDigest} upstream`,
    );
    expect(stderr).toContain("must already be in the mirror");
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

  test.each([
    "inventory-failure",
    "upstream-lookup-failure",
    "invalid-upstream-digest",
    "mirror-lookup-failure",
  ] as const)("stops before copying when %s occurs", (scenario) => {
    const { exitCode, copies, commands, digests, summary, stderr } =
      runMirror(scenario);

    expect(exitCode).not.toBe(0);
    expect(copies).toEqual([]);
    expect(commands.flat().some((argument) => argument.includes("redis"))).toBe(
      false,
    );
    expect(digests).toBe(
      scenario === "inventory-failure" ? "" : "source\treference\n",
    );
    expect(summary).toBe("");
    if (scenario === "invalid-upstream-digest") {
      expect(stderr).toContain("Invalid digest");
    }
    if (
      scenario !== "inventory-failure" &&
      scenario !== "invalid-upstream-digest"
    ) {
      expect(stderr).toContain("Cannot resolve");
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
});

describe("CI mirror lookup callers", () => {
  const rows = discoverMirrorCallers();

  test("every caller of the CI mirror lookup is in the reviewed table", () => {
    // A new, moved or changed caller fails here. Review its login and its
    // upstreams, then regenerate the table:
    //   bun scripts/ci-mirror-callers.ts > scripts/ci-mirror-callers.json
    const listed = new Map(callerTable.map((row) => [row.caller, row]));
    for (const row of rows) {
      expect(listed.get(row.caller), row.caller).toEqual(row);
    }
    expect(callerTable.map(({ caller }) => caller)).toEqual(
      rows.map(({ caller }) => caller),
    );
  });

  test("follows shell scripts and records conditional logins", () => {
    const row = (caller: string) =>
      rows.find((entry) => entry.caller === caller);
    for (const script of [
      "scripts/rehearse-migration-upgrade.sh",
      "scripts/ci/build-sandbox-image.sh",
    ]) {
      expect(row(script)?.upstreams, script).toContain("docker-hub");
    }
    expect(
      row(
        ".github/workflows/ci.yml > migration-upgrade-rehearsal > Rehearse the upgrade from the promoted release at scale",
      ),
    ).toMatchObject({ login: "no", mergeGroup: true });
    // The planner's login may be skipped or may fail.
    expect(
      row(".github/workflows/ci.yml > ci-plan > Resolve available CI images"),
    ).toMatchObject({ login: "conditional", mergeGroup: true });
  });
});
