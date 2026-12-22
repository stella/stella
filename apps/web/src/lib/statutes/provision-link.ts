type ProvisionInTextOptions = {
  /** The provision or subdivision, by its number. */
  anchorId: string;
  /** ISO day the provision is read for. */
  day: string;
  /** Its wording on that day, once read: the anchors it is printed under. */
  read: { anchorId: string; citedAnchorId: string | null } | null | undefined;
};

/**
 * Where in a consolidation's text a link opens a provision: at the anchor of
 * the wording already read, else at its number with the day, which the page
 * resolves by the same rule.
 */
export const provisionInText = ({
  anchorId,
  day,
  read,
}: ProvisionInTextOptions) =>
  read === null || read === undefined
    ? { hash: anchorId, search: { wordingDay: day } }
    : { hash: read.citedAnchorId ?? read.anchorId, search: {} };
