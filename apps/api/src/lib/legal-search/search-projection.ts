/**
 * What a legal search's caller shows of each hit. Every caller names one, and
 * the search derives its reads from it (`legalSearchReads`), so a field no
 * caller shows is never asked of the engine. The set is closed: a caller that
 * shows something new adds a projection here, never a flag of its own.
 */
export const LEGAL_SEARCH_PROJECTION = {
  /** Everything a reader shows: the excerpt, its anchor and each hit's words. */
  reading: "reading",
  /** The excerpt and its anchor, without the words each hit holds. */
  preview: "preview",
  /** What citing a hit takes: its identity, heading, language versions and links. */
  citation: "citation",
} as const;

export type LegalSearchProjection =
  (typeof LEGAL_SEARCH_PROJECTION)[keyof typeof LEGAL_SEARCH_PROJECTION];

/** Which hits' words a search reads. */
export const LEGAL_SEARCH_HIT_WORDS = {
  /** Every hit's, which the page states beside it. */
  everyHit: "every_hit",
  /** Only those the page's order is decided by; none when the order is the score's. */
  orderOnly: "order_only",
} as const;

export type LegalSearchHitWords =
  (typeof LEGAL_SEARCH_HIT_WORDS)[keyof typeof LEGAL_SEARCH_HIT_WORDS];

export type LegalSearchReads = {
  /** The highlight requests: each hit's excerpt and the passage it anchors. */
  readonly excerpts: boolean;
  readonly hitWords: LegalSearchHitWords;
};

const LEGAL_SEARCH_PROJECTION_READS = {
  reading: { excerpts: true, hitWords: LEGAL_SEARCH_HIT_WORDS.everyHit },
  preview: { excerpts: true, hitWords: LEGAL_SEARCH_HIT_WORDS.orderOnly },
  citation: { excerpts: false, hitWords: LEGAL_SEARCH_HIT_WORDS.orderOnly },
} as const satisfies Record<LegalSearchProjection, LegalSearchReads>;

/**
 * The reads a projection takes. A request that names none is the public
 * search's own, which answers every field its schema describes.
 */
export const legalSearchProjectionOf = (
  projection: LegalSearchProjection | undefined,
): LegalSearchProjection => projection ?? LEGAL_SEARCH_PROJECTION.reading;

export const legalSearchReads = (
  projection: LegalSearchProjection | undefined,
): LegalSearchReads =>
  LEGAL_SEARCH_PROJECTION_READS[legalSearchProjectionOf(projection)];
