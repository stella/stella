import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  checkoutTemplatePacksPinViolations,
  dockerfileMountViolations,
  gitlinkCommit,
  railwayDockerfileMountViolations,
  railwayTemplateDockerfiles,
  railwayWebBuildVariableViolations,
  templatePacksPinViolations,
} from "./railway-dockerfile-builds";

const repositoryRoot = path.resolve(import.meta.dir, "..");
const manifest: unknown = JSON.parse(
  readFileSync(
    path.join(repositoryRoot, "railway/template-manifest.json"),
    "utf-8",
  ),
);

describe("dockerfileMountViolations", () => {
  test("flags a mount of every type and spelling", () => {
    const text = [
      "FROM oven/bun:1",
      "RUN --mount=type=cache,target=/root/.bun/install/cache \\",
      "    bun install",
      "RUN --mount=target=/root/.cache,type=cache bun run build",
      "RUN --mount=type=secret,id=token cat /run/secrets/token",
      "RUN --mount=type=bind,source=.,target=/src true",
      "RUN --network=none --mount=type=ssh true",
      "RUN --MOUNT=type=tmpfs,target=/t true",
      "RUN --mount type=cache,target=/c true",
    ].join("\n");

    expect(dockerfileMountViolations("Dockerfile", text)).toEqual(
      [2, 4, 5, 6, 7, 8, 9].map((line) =>
        expect.stringContaining(`Dockerfile:${line} `),
      ),
    );
  });

  // Sampled from main's web Dockerfile before source-map publication moved
  // out of the image: Railway refused to parse it.
  test("flags the secret mount Railway refused in the web Dockerfile", () => {
    const text = [
      "RUN --mount=type=secret,id=posthog_cli_api_key \\",
      '    POSTHOG_CLI_API_KEY="$(cat /run/secrets/posthog_cli_api_key)" \\',
      "    bun apps/web/scripts/publish-sourcemaps.ts",
    ].join("\n");

    expect(dockerfileMountViolations("apps/web/Dockerfile", text)).toEqual([
      expect.stringContaining("apps/web/Dockerfile:1 "),
    ]);
  });

  test("leaves comments and look-alike flags alone", () => {
    const text = [
      "# RUN --mount=type=cache,target=/root/.cache was dropped",
      "RUN echo no-mount=here --mountain=1",
      "COPY --from=builder /app /app",
    ].join("\n");

    expect(dockerfileMountViolations("Dockerfile", text)).toEqual([]);
  });
});

describe("railwayDockerfileMountViolations", () => {
  test("reads the template's Dockerfiles from the manifest", () => {
    expect(railwayTemplateDockerfiles(manifest)).toEqual([
      "apps/api/Dockerfile",
      "apps/web/Dockerfile",
      "docker/postgres/Dockerfile",
    ]);
  });

  test("the template's Dockerfiles mount nothing", () => {
    expect(railwayDockerfileMountViolations(repositoryRoot, manifest)).toEqual(
      [],
    );
  });

  test("a mount in a template Dockerfile is a violation", () => {
    const root = mkdtempSync(path.join(tmpdir(), "railway-dockerfiles-"));
    writeFileSync(
      path.join(root, "Dockerfile"),
      "FROM scratch\nRUN --mount=type=secret,id=key true\n",
    );

    expect(
      railwayDockerfileMountViolations(root, {
        services: { api: { build: { dockerfilePath: "Dockerfile" } } },
      }),
    ).toEqual([expect.stringContaining("Dockerfile:2 ")]);
  });

  test("fails closed on a missing Dockerfile or a manifest without builds", () => {
    const root = mkdtempSync(path.join(tmpdir(), "railway-dockerfiles-"));

    expect(
      railwayDockerfileMountViolations(root, {
        services: { api: { build: { dockerfilePath: "missing/Dockerfile" } } },
      }),
    ).toEqual([expect.stringContaining("missing/Dockerfile is named")]);
    expect(
      railwayDockerfileMountViolations(root, {
        services: { api: { build: { dockerfilePath: "" } } },
      }),
    ).toEqual([expect.stringContaining(" is named")]);
    expect(railwayDockerfileMountViolations(root, {})).toEqual([
      "The Railway template manifest names no Dockerfile builds",
    ]);
  });
});

describe("template-pack content pin", () => {
  const commit = "6abcec0fbd61651ed8b70c407a4b0c3f80570d0f";
  const other = "0123456789abcdef0123456789abcdef01234567";
  const stageLine = `160000 ${commit} 0\tpackages/template-packs/content\n`;

  test("reads the submodule commit from the index", () => {
    expect(gitlinkCommit(stageLine)).toBe(commit);
    expect(
      gitlinkCommit(`100644 ${commit} 0\tpackages/template-packs/content`),
    ).toBeUndefined();
    expect(gitlinkCommit(`160000 ${commit} 0\tother/path`)).toBeUndefined();
    expect(gitlinkCommit("")).toBeUndefined();
  });

  test("accepts a pin equal to the submodule commit", () => {
    expect(
      templatePacksPinViolations({ stageLine, pin: `${commit}\n` }),
    ).toEqual([]);
  });

  test("rejects a submodule bump that leaves the pin behind", () => {
    expect(
      templatePacksPinViolations({ stageLine, pin: `${other}\n` }),
    ).toEqual([
      expect.stringContaining(
        `names ${other}, but the submodule is at ${commit}`,
      ),
    ]);
  });

  test("rejects a missing, malformed or unterminated pin and a missing submodule", () => {
    expect(templatePacksPinViolations({ stageLine, pin: undefined })).toEqual([
      expect.stringContaining("is missing"),
    ]);
    for (const pin of [
      commit,
      `${commit.toUpperCase()}\n`,
      `${commit}\n\n`,
      "\n",
    ]) {
      expect(templatePacksPinViolations({ stageLine, pin })).toEqual([
        expect.stringContaining("one full lowercase commit SHA"),
      ]);
    }
    expect(
      templatePacksPinViolations({ stageLine: "", pin: `${commit}\n` }),
    ).toEqual([expect.stringContaining("must be a git submodule")]);
  });

  test("this checkout's pin matches its submodule", () => {
    expect(checkoutTemplatePacksPinViolations(repositoryRoot)).toEqual([]);
  });
});

describe("Railway web build variables", () => {
  const contract = {
    VITE_API_URL: "PUBLIC_API_URL",
    VITE_DOCUMENTS_BUCKET: "S3_BUCKET",
    VITE_SELFHOST: "VITE_SELFHOST",
  };
  const dockerfile = [
    "FROM deps AS web-build",
    "ARG PUBLIC_API_URL",
    "ARG S3_BUCKET",
    "ARG VITE_SELFHOST=true",
    "RUN bun --filter @stll/web build",
    "",
  ].join("\n");

  test("flags a required client variable whose build argument is never set", () => {
    // The template's web service set only its two URLs, so the built server
    // refused to start without the documents bucket.
    expect(
      railwayWebBuildVariableViolations({
        requiredClientVariables: [
          "VITE_API_URL",
          "VITE_DOCUMENTS_BUCKET",
          "VITE_SELFHOST",
        ],
        contract,
        templateVariables: { PUBLIC_API_URL: "https://api.example.test" },
        dockerfile,
      }),
    ).toEqual([
      "web template variables must set S3_BUCKET: the web build requires VITE_DOCUMENTS_BUCKET from it",
    ]);
  });

  test("an empty value or a default outside the build stage sets nothing", () => {
    const defaults = [
      "ARG S3_BUCKET=shared",
      "FROM deps AS web-build",
      'ARG PUBLIC_API_URL=""',
      "ARG VITE_SELFHOST=$SELFHOST",
      "RUN bun --filter @stll/web build",
      "",
    ].join("\n");
    expect(
      railwayWebBuildVariableViolations({
        requiredClientVariables: [
          "VITE_API_URL",
          "VITE_DOCUMENTS_BUCKET",
          "VITE_SELFHOST",
        ],
        contract,
        templateVariables: { S3_BUCKET: "" },
        dockerfile: defaults,
      }),
    ).toEqual([
      "web template variables must set PUBLIC_API_URL: the web build requires VITE_API_URL from it",
      "web template variables must set S3_BUCKET: the web build requires VITE_DOCUMENTS_BUCKET from it",
      "web template variables must set VITE_SELFHOST: the web build requires VITE_SELFHOST from it",
    ]);
  });

  test("a quoted literal default sets its argument; quoted expansions do not", () => {
    const defaults = [
      "FROM deps AS web-build",
      'ARG PUBLIC_API_URL="https://api.example.test"',
      'ARG S3_BUCKET="$BUCKET"',
      "ARG VITE_SELFHOST='true'",
      "RUN bun --filter @stll/web build",
      "",
    ].join("\n");
    expect(
      railwayWebBuildVariableViolations({
        requiredClientVariables: [
          "VITE_API_URL",
          "VITE_DOCUMENTS_BUCKET",
          "VITE_SELFHOST",
        ],
        contract,
        templateVariables: {},
        dockerfile: defaults,
      }),
    ).toEqual([
      "web template variables must set S3_BUCKET: the web build requires VITE_DOCUMENTS_BUCKET from it",
    ]);
  });

  test("flags a required client variable the build contract does not map", () => {
    expect(
      railwayWebBuildVariableViolations({
        requiredClientVariables: ["VITE_NEW_ENDPOINT"],
        contract,
        templateVariables: {},
        dockerfile,
      }),
    ).toEqual([
      "web client variable VITE_NEW_ENDPOINT has no build argument in the build contract",
    ]);
  });

  test("the template sets every build argument the web build requires", () => {
    const result = Bun.spawnSync(
      [process.execPath, "scripts/check-railway-template-shape.ts"],
      { cwd: repositoryRoot, stdout: "pipe", stderr: "pipe" },
    );
    expect(result.stderr.toString()).not.toContain(
      "web template variables must set",
    );
    expect(result.exitCode).toBe(0);
  });
});
