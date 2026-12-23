/** What deleting a folder does with the items inside it. */
export const ENTITY_DELETE_MODE = {
  withContents: "with_contents",
  onlyIfEmpty: "only_if_empty",
} as const;

export const ENTITY_DELETE_MODES = [
  ENTITY_DELETE_MODE.withContents,
  ENTITY_DELETE_MODE.onlyIfEmpty,
] as const satisfies readonly (typeof ENTITY_DELETE_MODE)[keyof typeof ENTITY_DELETE_MODE][];

/** An `only_if_empty` deletion found something inside one of the folders. */
export const FOLDER_NOT_EMPTY_REFUSAL_CODE = "folder_not_empty";
