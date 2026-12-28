import { SKILL_FILE_NAME } from "@stll/skills/format";

type Person = { id: string; name: string };

/** What a read of a skill tells about who changed it last. */
export type SkillEditors = {
  draft: {
    editors: readonly Person[];
    files: readonly { editorId: string | null; path: string }[];
    textEditorId: string | null;
  } | null;
  /** Who last changed the published skill. */
  updatedBy: Person | null;
};

/**
 * The colleague who last changed a file of the skill, or its details when no
 * path is given. Null when that is unknown, or the person themselves in
 * another window.
 */
export const lastColleague = (
  { draft, updatedBy }: SkillEditors,
  { path, userId }: { path?: string | undefined; userId: string },
): Person | null => {
  const editorId =
    path === undefined || path === SKILL_FILE_NAME
      ? draft?.textEditorId
      : draft?.files.find((file) => file.path === path)?.editorId;
  const editor =
    draft === null
      ? updatedBy
      : draft.editors.find(({ id }) => id === editorId);
  return editor === undefined || editor === null || editor.id === userId
    ? null
    : { id: editor.id, name: editor.name };
};
