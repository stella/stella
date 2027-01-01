import { panic } from "better-result";
import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import type { Mock } from "bun:test";

import { loadCatalogue } from "@stll/catalogue";

import { loadPublicToolDetail } from "@/lib/public-tools-data";
import * as githubContent from "@/lib/public-tools-github-content";

// The detail every visitor's page is drawn from, with only the read of the
// tool's own repository replaced.
let readMarkdown: Mock<typeof githubContent.loadGithubSkillMarkdown>;
beforeEach(() => {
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

const answerOf = async (slug: string) =>
  (await loadPublicToolDetail(slug))?.documentAnswer;

test("a skill whose instructions could not be read is stated as degraded, and as complete once they are", async () => {
  const slug = slugOf(
    (entry) => entry.kind === "skill" && entry.source === "github",
  );
  readMarkdown.mockResolvedValue(null);
  expect(await answerOf(slug)).toBe("degraded");
  readMarkdown.mockResolvedValue("# Instructions");
  expect(await answerOf(slug)).toBe("complete");
});

test("an entry that reads no instructions is complete without them", async () => {
  readMarkdown.mockResolvedValue(null);
  expect(await answerOf(slugOf((entry) => entry.kind === "native-tool"))).toBe(
    "complete",
  );
});
