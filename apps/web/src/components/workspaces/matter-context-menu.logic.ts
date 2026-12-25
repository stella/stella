export const matterMenuLifecycle = (isArchived: boolean, canUpdate: boolean) =>
  isArchived
    ? ({
        action: canUpdate ? "unarchive" : "none",
        editing: "read-only",
        deletion: "unarchive-first",
      } as const)
    : ({
        action: canUpdate ? "archive" : "none",
        editing: "editable",
        deletion: "allowed",
      } as const);

/**
 * Matches Matter info: anyone who can update an active matter can add members,
 * regardless of whether a client is assigned yet.
 */
export const canOfferAddMatterMember = (
  isArchived: boolean,
  canUpdate: boolean,
): boolean =>
  canUpdate &&
  matterMenuLifecycle(isArchived, canUpdate).editing === "editable";
