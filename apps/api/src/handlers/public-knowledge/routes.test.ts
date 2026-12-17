import { panic, Result } from "better-result";
import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import * as v from "valibot";

import {
  createBundledTemplatePackCatalogue,
  createTemplatePackCatalogue,
  TemplatePackContentError,
} from "@stll/template-packs";
import {
  createFixtureTemplatePackCatalogue,
  FIXTURE_TEMPLATE_PACKS,
  fixtureTemplatePackContentRoot,
} from "@stll/template-packs/fixtures";
import { createTestState } from "@stll/test-state";

import { env } from "@/api/env";
import { envApiServerSchema } from "@/api/env-schema";
import {
  createPublicKnowledgeRoute,
  publicKnowledgeRoute,
} from "@/api/handlers/public-knowledge/routes";
import { createHttpApp } from "@/api/http/app";
import { responseCachePolicy } from "@/api/http/cache";
import type { RouteDefinition, RouteEntry } from "@/api/http/route";
import { isSafePublicHandler } from "@/api/lib/api-handlers";
import { fileSecurityRejection } from "@/api/lib/file-scan/rejection";
import {
  FileScanRejectedError,
  scanUpload,
} from "@/api/lib/file-scan/scan-upload";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import { serveForTest } from "@/api/tests/helpers/test-server";

const testState = createTestState({ file: import.meta.path, config: env });

/**
 * The routes on a real port behind the pipeline stages their answers depend
 * on: the error boundary, and the cache policy that stamps every answer.
 */
const serve = (route: readonly RouteEntry[]) =>
  serveForTest(
    createHttpApp({
      routes: route,
      middleware: [responseCachePolicy, errorBoundary],
    }),
  );

const production = serve(publicKnowledgeRoute);
afterAll(async () => {
  await production.stop();
});

const request = async (path: string, cookie?: string) =>
  await production.fetch(
    new Request(`http://localhost${path}`, {
      headers: cookie ? { cookie } : undefined,
    }),
  );

/** The handler a safe factory registered, behind its route definition. */
const handlerOf = (definition: RouteDefinition): unknown =>
  "handler" in definition ? definition.handler : undefined;

const withFeature = async (enabled: boolean, run: () => Promise<void>) => {
  const previous = env.FEATURE_PUBLIC_KNOWLEDGE;
  testState.setConfig("FEATURE_PUBLIC_KNOWLEDGE", enabled);
  try {
    await run();
  } finally {
    testState.setConfig("FEATURE_PUBLIC_KNOWLEDGE", previous);
  }
};

describe("public knowledge routes", () => {
  test("the deployment flag defaults off and hides every route", async () => {
    expect(
      v.parse(envApiServerSchema.FEATURE_PUBLIC_KNOWLEDGE, undefined),
    ).toBe(false);
    await withFeature(false, async () => {
      for (const path of [
        "/public/knowledge/template-packs",
        "/public/knowledge/template-packs/general-legal",
        "/public/knowledge/template-packs/general-legal/templates/mutual-nda",
        "/public/knowledge/template-packs/general-legal/templates/mutual-nda/preview",
        "/public/knowledge/playbook-starters",
        "/public/knowledge/playbook-starters/nda",
      ]) {
        const response = await request(path);
        expect(response.status).toBe(404);
        expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      }
    });
  });

  test("unknown and non-public packs are not readable", async () => {
    await withFeature(true, async () => {
      for (const path of [
        "/public/knowledge/template-packs/not-public",
        "/public/knowledge/template-packs/not-public/templates/nda",
        "/public/knowledge/template-packs/not-public/templates/nda/preview",
        "/public/knowledge/playbook-starters/unknown",
      ]) {
        const response = await request(path);
        expect(response.status).toBe(404);
        expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      }
      const invalid = await request(
        `/public/knowledge/template-packs/${"a".repeat(65)}`,
      );
      expect(invalid.status).toBeGreaterThanOrEqual(400);
      expect(invalid.headers.get("Cache-Control")).toBe("private, no-store");
      const privatePack = FIXTURE_TEMPLATE_PACKS.at(0);
      if (!privatePack) {
        throw new Error("Fixture pack missing");
      }
      expect(privatePack.publicDisplay).toBe(false);
      const privateTemplate = privatePack.templates.at(0);
      if (!privateTemplate) {
        throw new Error("Fixture template missing");
      }
      await using privateRoute = serve(
        createPublicKnowledgeRoute(() => createFixtureTemplatePackCatalogue()),
      );
      for (const path of [
        `/public/knowledge/template-packs/${privatePack.id}`,
        `/public/knowledge/template-packs/${privatePack.id}/templates/${privateTemplate.slug}`,
      ]) {
        const response = await privateRoute.fetch(
          new Request(`http://localhost${path}`),
        );
        expect(response.status).toBe(404);
        expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      }
    });
  });

  test.each([
    "missing",
    "empty",
    "zero-byte",
    "directory",
    "inaccessible-ancestor",
    "unreadable",
    "io-error",
  ] as const)(
    "unavailable template content returns an empty public list (%s)",
    async (state) => {
      const fixture =
        FIXTURE_TEMPLATE_PACKS.at(0) ?? panic("Fixture pack missing");
      const publicPack = { ...fixture, publicDisplay: true };
      expect(
        createFixtureTemplatePackCatalogue([publicPack]).list(),
      ).toHaveLength(1);
      const directory = mkdtempSync(
        nodePath.join(tmpdir(), "public-template-content-"),
      );
      const contentRoot = nodePath.join(directory, "content");
      try {
        if (state !== "missing") {
          mkdirSync(nodePath.join(contentRoot, "packs"), { recursive: true });
        }
        if (state === "zero-byte" || state === "directory") {
          for (const template of publicPack.templates) {
            const file = nodePath.join(
              contentRoot,
              "packs",
              publicPack.id,
              template.file,
            );
            mkdirSync(nodePath.dirname(file), { recursive: true });
            if (state === "directory") {
              mkdirSync(file, { recursive: true });
            } else {
              writeFileSync(file, "");
            }
          }
        }
        if (
          state === "inaccessible-ancestor" ||
          state === "unreadable" ||
          state === "io-error"
        ) {
          cpSync(fixtureTemplatePackContentRoot(), contentRoot, {
            recursive: true,
          });
          const template =
            publicPack.templates.at(0) ?? panic("Fixture template missing");
          const file = nodePath.join(
            contentRoot,
            "packs",
            publicPack.id,
            template.file,
          );
          if (state === "inaccessible-ancestor") {
            chmodSync(nodePath.join(contentRoot, "packs"), 0);
          } else if (state === "unreadable") {
            chmodSync(file, 0);
          } else {
            rmSync(file);
            symlinkSync(nodePath.basename(file), file);
          }
        }
        const catalogue = createTemplatePackCatalogue({
          packs: [publicPack],
          contentRoot,
          availability: "readable",
        });
        await using route = serve(createPublicKnowledgeRoute(() => catalogue));
        await withFeature(true, async () => {
          const response = await route.fetch(
            new Request("http://localhost/public/knowledge/template-packs"),
          );
          expect(response.status).toBe(200);
          expect(await response.json()).toEqual({ items: [] });
          const template =
            publicPack.templates.at(0) ?? panic("Fixture template missing");
          const packPath = `/public/knowledge/template-packs/${publicPack.id}`;
          for (const path of [
            packPath,
            `${packPath}/templates/${template.slug}`,
            `${packPath}/templates/${template.slug}/preview`,
          ]) {
            const missing = await route.fetch(
              new Request(`http://localhost${path}`),
            );
            expect(missing.status).toBe(404);
            expect(missing.headers.get("Cache-Control")).toBe(
              "private, no-store",
            );
          }
        });
      } finally {
        if (state === "inaccessible-ancestor") {
          chmodSync(nodePath.join(contentRoot, "packs"), 0o755);
        }
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  test("two preview requests scan and render the static bytes once", async () => {
    await withFeature(true, async () => {
      const pack = FIXTURE_TEMPLATE_PACKS.at(0);
      const template = pack?.templates.at(0);
      if (!pack || !template) {
        throw new Error("Fixture template missing");
      }
      const catalogue = createFixtureTemplatePackCatalogue([
        { ...pack, publicDisplay: true },
      ]);
      let scans = 0;
      const rendered: ScannedFile[] = [];
      await using route = serve(
        createPublicKnowledgeRoute(() => catalogue, {
          scan: async (input) => {
            scans += 1;
            return await scanUpload(input);
          },
          renderPreview: async (file) => {
            rendered.push(file);
            return await Promise.resolve({
              paragraphs: [],
              charCount: 0,
              structureErrors: [],
              clauseSlots: [],
            });
          },
        }),
      );
      const path = `/public/knowledge/template-packs/${pack.id}/templates/${template.slug}/preview`;
      const first = await route.fetch(new Request(`http://localhost${path}`));
      const second = await route.fetch(new Request(`http://localhost${path}`));
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(await first.text()).toBe(await second.text());
      expect(scans).toBe(1);
      expect(rendered).toHaveLength(1);
      expect(rendered[0]?.source.type).toBe("scan");
    });
  });

  test("a preview request never waits on another request's render", async () => {
    await withFeature(true, async () => {
      const pack = FIXTURE_TEMPLATE_PACKS.at(0);
      const template = pack?.templates.at(0);
      if (!pack || !template) {
        throw new Error("Fixture template missing");
      }
      const catalogue = createFixtureTemplatePackCatalogue([
        { ...pack, publicDisplay: true },
      ]);
      const held = Promise.withResolvers<undefined>();
      let renders = 0;
      await using route = serve(
        createPublicKnowledgeRoute(() => catalogue, {
          renderPreview: async () => {
            renders += 1;
            if (renders === 1) {
              await held.promise;
            }
            return {
              paragraphs: [],
              charCount: 0,
              structureErrors: [],
              clauseSlots: [],
            };
          },
        }),
      );
      const path = `/public/knowledge/template-packs/${pack.id}/templates/${template.slug}/preview`;
      const requests = [
        route.fetch(new Request(`http://localhost${path}`)),
        route.fetch(new Request(`http://localhost${path}`)),
      ];

      // One request is answered by its own render while the other's is held.
      expect((await Promise.race(requests)).status).toBe(200);
      expect(renders).toBe(2);
      held.resolve(undefined);
      for (const response of await Promise.all(requests)) {
        expect(response.status).toBe(200);
      }
    });
  });

  test("a rejecting scan of bundled bytes is a server fault", async () => {
    await withFeature(true, async () => {
      const pack = FIXTURE_TEMPLATE_PACKS.at(0);
      const template = pack?.templates.at(0);
      if (!pack || !template) {
        throw new Error("Fixture template missing");
      }
      const catalogue = createFixtureTemplatePackCatalogue([
        { ...pack, publicDisplay: true },
      ]);
      const rejection = fileSecurityRejection({
        verdict: "reject",
        findings: [
          { rule: "corrupt-zip", severity: "reject", message: "not a zip" },
        ],
      });
      if (!rejection) {
        throw new Error("Rejection fixture missing");
      }
      let scans = 0;
      let renders = 0;
      await using route = serve(
        createPublicKnowledgeRoute(() => catalogue, {
          scan: async () => {
            scans += 1;
            return await Promise.resolve(
              Result.err(
                new FileScanRejectedError({
                  message: rejection.message,
                  rejection,
                  inspectionFailures: [],
                }),
              ),
            );
          },
          renderPreview: async () => {
            renders += 1;
            return await Promise.resolve({
              paragraphs: [],
              charCount: 0,
              structureErrors: [],
              clauseSlots: [],
            });
          },
        }),
      );
      const path = `/public/knowledge/template-packs/${pack.id}/templates/${template.slug}/preview`;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const response = await route.fetch(
          new Request(`http://localhost${path}`),
        );
        expect(response.status).toBe(503);
        expect(response.headers.get("Cache-Control")).toBe("private, no-store");
        const body = await response.text();
        expect(body).toContain("Preview unavailable");
        expect(body).not.toContain("not a zip");
      }
      // The verdict on hash-verified bytes is kept: the file is scanned once.
      expect(scans).toBe(1);
      expect(renders).toBe(0);
    });
  });

  test.each(["unreadable", "io-error"] as const)(
    "content becoming unavailable after advertisement returns a typed preview failure (%s)",
    async (state) => {
      const fixture =
        FIXTURE_TEMPLATE_PACKS.at(0) ?? panic("Fixture pack missing");
      const template =
        fixture.templates.at(0) ?? panic("Fixture template missing");
      const pack = { ...fixture, publicDisplay: true };
      const contentRoot = mkdtempSync(
        nodePath.join(tmpdir(), "public-template-read-"),
      );
      cpSync(fixtureTemplatePackContentRoot(), contentRoot, {
        recursive: true,
      });
      try {
        const catalogue = createTemplatePackCatalogue({
          packs: [pack],
          contentRoot,
          availability: "readable",
        });
        expect(catalogue.list()).toHaveLength(1);
        await using route = serve(createPublicKnowledgeRoute(() => catalogue));
        const file = nodePath.join(
          contentRoot,
          "packs",
          pack.id,
          template.file,
        );
        if (state === "unreadable") {
          chmodSync(file, 0);
        } else {
          rmSync(file);
          symlinkSync(nodePath.basename(file), file);
        }
        await withFeature(true, async () => {
          const packPath = `/public/knowledge/template-packs/${pack.id}`;
          for (const path of [
            packPath,
            `${packPath}/templates/${template.slug}`,
          ]) {
            expect(
              (await route.fetch(new Request(`http://localhost${path}`)))
                .status,
            ).toBe(200);
          }
          const response = await route.fetch(
            new Request(
              `http://localhost${packPath}/templates/${template.slug}/preview`,
            ),
          );
          expect(response.status).toBe(503);
          expect(response.headers.get("Cache-Control")).toBe(
            "private, no-store",
          );
          expect(await response.text()).not.toContain(contentRoot);
        });
      } finally {
        rmSync(contentRoot, { recursive: true, force: true });
      }
    },
  );

  test("unreadable bytes for an advertised template are a server fault", async () => {
    await withFeature(true, async () => {
      const pack = FIXTURE_TEMPLATE_PACKS.at(0);
      const template = pack?.templates.at(0);
      if (!pack || !template) {
        throw new Error("Fixture template missing");
      }
      const catalogue = createFixtureTemplatePackCatalogue([
        { ...pack, publicDisplay: true },
      ]);
      await using route = serve(
        createPublicKnowledgeRoute(() => ({
          ...catalogue,
          readTemplateDocx: async (ref) =>
            Result.err(
              new TemplatePackContentError({
                message: "hash mismatch",
                packId: ref.packId,
                slug: ref.slug,
              }),
            ),
        })),
      );
      const response = await route.fetch(
        new Request(
          `http://localhost/public/knowledge/template-packs/${pack.id}/templates/${template.slug}/preview`,
        ),
      );
      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(await response.text()).not.toContain("hash mismatch");
    });
  });

  test("renderer failures are not shared-cacheable", async () => {
    await withFeature(true, async () => {
      const pack = FIXTURE_TEMPLATE_PACKS.at(0);
      const template = pack?.templates.at(0);
      if (!pack || !template) {
        throw new Error("Fixture template missing");
      }
      const catalogue = createFixtureTemplatePackCatalogue([
        { ...pack, publicDisplay: true },
      ]);
      await using route = serve(
        createPublicKnowledgeRoute(() => catalogue, {
          renderPreview: async () => {
            throw new Error("Preview failed");
          },
        }),
      );
      const response = await route.fetch(
        new Request(
          `http://localhost/public/knowledge/template-packs/${pack.id}/templates/${template.slug}/preview`,
        ),
      );
      expect(response.status).toBe(500);
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    });
  });

  test("session cookies cannot change static responses or set a cookie", async () => {
    await withFeature(true, async () => {
      const paths = [
        "/public/knowledge/template-packs",
        "/public/knowledge/playbook-starters",
        "/public/knowledge/playbook-starters/nda",
      ];
      if (
        createBundledTemplatePackCatalogue(env.TEMPLATE_PACKS_CONTENT_DIR).get(
          "general-legal",
        )
      ) {
        paths.push(
          "/public/knowledge/template-packs/general-legal",
          "/public/knowledge/template-packs/general-legal/templates/mutual-nda",
          "/public/knowledge/template-packs/general-legal/templates/mutual-nda/preview",
        );
      }
      for (const path of paths) {
        const anonymous = await request(path);
        const member = await request(
          path,
          "better-auth.session_token=arbitrary",
        );
        expect(anonymous.status).toBe(200);
        expect(member.status).toBe(200);
        expect(anonymous.headers.get("Cache-Control")).toBe(
          "public, max-age=300",
        );
        expect(anonymous.headers.get("Set-Cookie")).toBeNull();
        expect(member.headers.get("Set-Cookie")).toBeNull();
        expect(await anonymous.text()).toBe(await member.text());
      }
    });
  });

  test("every declared route uses the public handler factory", () => {
    expect(
      publicKnowledgeRoute
        .map((route) => `${route.method} ${route.path}`)
        .toSorted(),
    ).toEqual([
      "GET /public/knowledge/playbook-starters",
      "GET /public/knowledge/playbook-starters/:id",
      "GET /public/knowledge/template-packs",
      "GET /public/knowledge/template-packs/:packId",
      "GET /public/knowledge/template-packs/:packId/templates/:templateId",
      "GET /public/knowledge/template-packs/:packId/templates/:templateId/preview",
    ]);
    expect(
      publicKnowledgeRoute.every((route) =>
        isSafePublicHandler(handlerOf(route.definition)),
      ),
    ).toBe(true);
  });
});
