import { SKILL_FILE_NAME } from "@stll/skills/format";
import { Temporal } from "@stll/time";

import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import {
  adoptReviewedBody,
  matchesSkillBuffers,
} from "@/components/inspector/skill-history/skill-file-buffers";
import { toEditorMarkdown } from "@/components/skill-body-markdown";

import type { SkillPathMove } from "./skill-tree-paths.logic";

const openSkillTabs = (skillId: string) =>
  useInspectorTabsStore
    .getState()
    .tabs.flatMap((tab) =>
      tab.type === "skill-resource" && tab.skillId === skillId ? [tab] : [],
    );

const hasDraft = (skillId: string, path: string, saved: string) =>
  !matchesSkillBuffers(skillId, new Map([[path, saved]]), new Set([path]));

type SkillDraftsArgs = {
  skillId: string;
  /** SKILL.md as last read; an autosave can be newer. */
  body: string;
  /** Reads SKILL.md again, or null when the read fails. */
  readBody: () => Promise<string | null>;
  paths: readonly string[];
};

/**
 * The saved SKILL.md once no open editor holds unsaved text a move would
 * replace, or the files that do. Moved files are closed and opened again, and
 * SKILL.md can come back with new links.
 */
export const readMoveDrafts = async ({
  skillId,
  body,
  readBody,
  paths,
}: SkillDraftsArgs): Promise<
  { type: "saved"; body: string } | { type: "drafts"; paths: string[] }
> => {
  const moving = new Set(paths);
  const drafts = openSkillTabs(skillId)
    .filter(
      (tab) =>
        tab.target === "resource" &&
        moving.has(tab.resourcePath) &&
        hasDraft(skillId, tab.resourcePath, tab.content),
    )
    .map((tab) => tab.resourcePath);
  const saved = hasDraft(skillId, SKILL_FILE_NAME, body)
    ? await readBody()
    : body;
  if (saved === null || hasDraft(skillId, SKILL_FILE_NAME, saved)) {
    drafts.unshift(SKILL_FILE_NAME);
  }
  return saved === null || drafts.length > 0
    ? { type: "drafts", paths: drafts }
    : { type: "saved", body: saved };
};

type CachedSkill = {
  body: string;
  updatedAt: string;
  resources: readonly { path: string; content: string }[];
};

type SavedSkillText = {
  /** The version the save was made on, and the one it made. */
  base: string;
  updatedAt: string;
  body?: string | undefined;
  moves?: readonly SkillPathMove[] | undefined;
  resources?: readonly { path: string; content: string }[] | undefined;
};

/**
 * The cached skill with a save of ours in it, for editors that open before the
 * next read. Text and version change together. A cache already behind the save
 * keeps its version: its other files may be stale, and naming the new version
 * would let their next save replace newer text.
 */
export const withSavedSkillText = <TSkill extends CachedSkill>(
  skill: TSkill,
  { base, updatedAt, body, moves, resources }: SavedSkillText,
) => {
  if (Temporal.Instant.compare(skill.updatedAt, updatedAt) >= 0) {
    return skill;
  }
  const moved = new Map(
    moves?.map(({ oldPath, newPath }) => [oldPath, newPath]),
  );
  const saved = new Map(resources?.map(({ path, content }) => [path, content]));
  return {
    ...skill,
    body: body ?? skill.body,
    updatedAt: skill.updatedAt === base ? updatedAt : skill.updatedAt,
    resources: skill.resources.map((file) => {
      const path = moved.get(file.path) ?? file.path;
      return { ...file, path, content: saved.get(path) ?? file.content };
    }),
  };
};

type OpenFile = {
  path: string;
  content: string;
  updatedAt: string | undefined;
};

type ApplySkillMoveArgs = {
  skillId: string;
  /** SKILL.md before the move. */
  savedBody: string;
  /** SKILL.md text on its way to a save, which outlives its open editor. */
  unsavedBody: string | undefined;
  /** The version the move was made on, and the one it saved. */
  base: string;
  updatedAt: string;
  moves: readonly SkillPathMove[];
  rewrites:
    | {
        body?: string | undefined;
        resources: readonly { path: string; content: string }[];
      }
    | undefined;
  open: (file: OpenFile) => void;
};

/**
 * Bring open editors to what a move saved. An editor typed into while the
 * move ran keeps its text and its old version, so its next save is refused
 * as a conflict instead of undoing the new links. Answers whether that
 * happened to SKILL.md.
 */
export const applySkillMove = ({
  skillId,
  savedBody,
  unsavedBody,
  base,
  updatedAt,
  moves,
  rewrites,
  open,
}: ApplySkillMoveArgs): { body: "current" | "draft" } => {
  const { closeTab, updateSkillResourceTabContent } =
    useInspectorTabsStore.getState();
  const moved = new Map(
    moves.map(({ oldPath, newPath }) => [oldPath, newPath]),
  );
  const rewritten = new Map(
    rewrites?.resources.map(({ path, content }) => [path, content]),
  );
  const body = rewrites?.body;
  const keepsBody =
    body !== undefined &&
    (hasDraft(skillId, SKILL_FILE_NAME, savedBody) ||
      (unsavedBody !== undefined &&
        toEditorMarkdown(unsavedBody) !== toEditorMarkdown(savedBody)));
  for (const tab of openSkillTabs(skillId)) {
    const to = moved.get(tab.resourcePath);
    const content =
      tab.target === "body" ? body : rewritten.get(to ?? tab.resourcePath);
    // Text the move left alone is current only if it was before.
    const version =
      content !== undefined || tab.updatedAt === base
        ? updatedAt
        : tab.updatedAt;
    if (tab.target === "resource" && to !== undefined) {
      if (!hasDraft(skillId, tab.resourcePath, tab.content)) {
        closeTab(tab.id);
        open({ path: to, content: content ?? tab.content, updatedAt: version });
      }
    } else if (content === undefined) {
      updateSkillResourceTabContent(tab.id, tab.content, version);
    } else if (
      tab.target === "body"
        ? !keepsBody
        : !hasDraft(skillId, tab.resourcePath, tab.content)
    ) {
      updateSkillResourceTabContent(tab.id, content, version, { skillId });
    }
  }
  if (body !== undefined && !keepsBody) {
    adoptReviewedBody(skillId, body, updatedAt);
  }
  return { body: keepsBody ? "draft" : "current" };
};
