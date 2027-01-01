import { panic } from "better-result";
import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import type { Mock } from "bun:test";

import { loadCatalogue } from "@stll/catalogue";
import { createTestState } from "@stll/test-state";

import { env } from "@/env";
import { publicToolPath } from "@/lib/knowledge/public-tools-path";
import * as githubContent from "@/lib/public-tools-github-content";
import { SSR_CACHE_CLASS_HEADER } from "@/route-response-policy";
import { Route as rootRoute } from "@/routes/__root";
import { Route as toolEntryRoute } from "@/routes/knowledge/tools_.$entry";

// The page every visitor gets, from its loader to the root's response headers,
// with only the read of the tool's own repository replaced.
const deployment = createTestState({ file: import.meta.path, config: env });
let readMarkdown: Mock<typeof githubContent.loadGithubSkillMarkdown>;
beforeEach(() => {
  // A deployment whose published tools are open to search engines.
  deployment.setConfig("VITE_PUBLIC_KNOWLEDGE_ENABLED", true);
  deployment.setConfig("VITE_PUBLIC_KNOWLEDGE_INDEXING_ENABLED", true);
  deployment.setConfig("VITE_SEO_INDEXABLE", true);
  readMarkdown = spyOn(githubContent, "loadGithubSkillMarkdown");
});
afterEach(() => {
  mock.restore();
});

const slugOf = (
  matches: (entry: ReturnType<typeof loadCatalogue>[number]) => boolean,
) =>
  loadCatalogue().find(matches)?.slug ??
  panic("The catalogue holds no such entry.");

const isHook = (
  value: unknown,
): value is (args: Record<string, unknown>) => unknown =>
  typeof value === "function";
const invoke = async (hook: unknown, args: Record<string, unknown>) =>
  isHook(hook) ? await hook(args) : panic("The route has no such hook.");

/** The cache class the root writes for the tool's page. */
const cacheClassOf = async (slug: string) => {
  const loaderData = await invoke(toolEntryRoute.options.loader, {
    params: { entry: slug },
  });
  return await invoke(rootRoute.options.headers, {
    matches: [
      { fullPath: "/", pathname: "/", status: "success", ssr: true },
      {
        fullPath: "/knowledge/tools/$entry",
        pathname: publicToolPath(slug),
        status: "success",
        ssr: true,
        loaderData,
      },
    ],
  });
};

test("a skill's page is kept only once its instructions could be read", async () => {
  const slug = slugOf(
    (entry) => entry.kind === "skill" && entry.source === "github",
  );
  readMarkdown.mockResolvedValue(null);
  expect(await cacheClassOf(slug)).toEqual({
    [SSR_CACHE_CLASS_HEADER]: "public-degraded",
  });
  readMarkdown.mockResolvedValue("# Instructions");
  expect(await cacheClassOf(slug)).toEqual({
    [SSR_CACHE_CLASS_HEADER]: "public-indexable",
  });
});

test("the page of a tool that has no instructions to read is kept", async () => {
  readMarkdown.mockResolvedValue(null);
  expect(
    await cacheClassOf(slugOf((entry) => entry.kind === "native-tool")),
  ).toEqual({ [SSR_CACHE_CLASS_HEADER]: "public-indexable" });
});
