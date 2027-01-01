import {
  isGithubSkillEntry,
  loadCatalogue,
  type LoadedCatalogueEntry,
} from "@stll/catalogue";

import { DOCUMENT_ANSWER } from "@/document-answer";

const findEntryBySlug = (slug: string): LoadedCatalogueEntry | undefined =>
  loadCatalogue().find((entry) => entry.slug === slug);

const loadSkillMarkdown = async (
  entry: LoadedCatalogueEntry,
): Promise<string | null> => {
  if (entry.kind !== "skill") {
    return null;
  }
  if (entry.source === "in-tree") {
    const { findCatalogueSkillInstallPayload } =
      await import("@stll/catalogue/install-payloads");
    return findCatalogueSkillInstallPayload(entry.slug)?.body ?? null;
  }
  const { loadGithubSkillMarkdown } =
    await import("@/lib/public-tools-github-content");
  return loadGithubSkillMarkdown(entry.slug);
};

export const loadPublicToolDetail = async (slug: string) => {
  const entry = findEntryBySlug(slug);
  if (!entry) {
    return null;
  }

  const markdown = await loadSkillMarkdown(entry);
  return {
    displayName: entry.displayName,
    // Only a skill kept in its own repository is read on request; every other
    // entry without markdown has none.
    documentAnswer:
      isGithubSkillEntry(entry) && markdown === null
        ? DOCUMENT_ANSWER.degraded
        : DOCUMENT_ANSWER.complete,
    entry,
    markdown,
  };
};
