import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  dockerfileCacheMountViolations,
  railwayDockerfileCacheMountViolations,
  railwayTemplateDockerfiles,
} from "./railway-dockerfile-cache-mounts";

const repositoryRoot = path.resolve(import.meta.dir, "..");
const manifest: unknown = JSON.parse(
  readFileSync(
    path.join(repositoryRoot, "railway/template-manifest.json"),
    "utf-8",
  ),
);

describe("dockerfileCacheMountViolations", () => {
  test("flags a cache mount whatever the order of its options", () => {
    const text = [
      "FROM oven/bun:1",
      "RUN --mount=type=cache,target=/root/.bun/install/cache \\",
      "    bun install",
      "RUN --mount=target=/root/.cache,type=cache bun run build",
      "RUN --mount=type=cache,id=s/service-root,target=/root/.cache true",
      'RUN --mount="type=cache,target=/c" true',
      'RUN --mount=target="/a b",TYPE=Cache true',
      "RUN --mount=target=/c,type=cache\\",
    ].join("\n");

    expect(dockerfileCacheMountViolations("Dockerfile", text)).toEqual(
      [2, 4, 5, 6, 7, 8].map((line) =>
        expect.stringContaining(`Dockerfile:${line} `),
      ),
    );
  });

  test("leaves secret and bind mounts and comments alone", () => {
    const text = [
      "# RUN --mount=type=cache,target=/root/.cache was dropped",
      "RUN --mount=type=secret,id=token cat /run/secrets/token",
      "RUN --mount=type=bind,source=.,target=/src true",
      "RUN --mount=type=cachefoo,target=/x true",
    ].join("\n");

    expect(dockerfileCacheMountViolations("Dockerfile", text)).toEqual([]);
  });
});

describe("railwayDockerfileCacheMountViolations", () => {
  test("reads the template's Dockerfiles from the manifest", () => {
    expect(railwayTemplateDockerfiles(manifest)).toEqual([
      "apps/api/Dockerfile",
      "apps/web/Dockerfile",
      "docker/postgres/Dockerfile",
    ]);
  });

  test("the template's Dockerfiles mount no cache", () => {
    expect(
      railwayDockerfileCacheMountViolations(repositoryRoot, manifest),
    ).toEqual([]);
  });

  test("a cache mount in a template Dockerfile is a violation", () => {
    const root = mkdtempSync(path.join(tmpdir(), "railway-dockerfiles-"));
    writeFileSync(
      path.join(root, "Dockerfile"),
      "FROM scratch\nRUN --mount=type=cache,target=/cache true\n",
    );

    expect(
      railwayDockerfileCacheMountViolations(root, {
        services: { api: { build: { dockerfilePath: "Dockerfile" } } },
      }),
    ).toEqual([expect.stringContaining("Dockerfile:2 ")]);
  });

  test("fails closed on a missing Dockerfile or a manifest without builds", () => {
    const root = mkdtempSync(path.join(tmpdir(), "railway-dockerfiles-"));

    expect(
      railwayDockerfileCacheMountViolations(root, {
        services: { api: { build: { dockerfilePath: "missing/Dockerfile" } } },
      }),
    ).toEqual([expect.stringContaining("missing/Dockerfile is named")]);
    expect(
      railwayDockerfileCacheMountViolations(root, {
        services: { api: { build: { dockerfilePath: "" } } },
      }),
    ).toEqual([expect.stringContaining(" is named")]);
    expect(railwayDockerfileCacheMountViolations(root, {})).toEqual([
      "The Railway template manifest names no Dockerfile builds",
    ]);
  });
});
