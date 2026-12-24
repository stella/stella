/**
 * The citation styles offered to people, in menu order. A style joins the
 * list once its output has been compared with the current guide; until then
 * nothing lists it, resolves to it or stores it.
 */
export const RELEASED_CITATION_STYLE_IDS = ["cz", "oscola", "eu"] as const;

export type ReleasedCitationStyleId =
  (typeof RELEASED_CITATION_STYLE_IDS)[number];
