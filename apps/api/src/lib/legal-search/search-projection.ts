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

type LegalSearchHitWords =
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

/** The projection a request that names none answers. */
export type LegalSearchDefaultProjection =
  typeof LEGAL_SEARCH_PROJECTION.reading;

/**
 * A corpus's answer fields by the read that fills them: `excerpt` by the
 * highlight requests, `words` by reading every hit's words.
 */
type LegalSearchFieldsByRead = {
  excerpt: PropertyKey;
  words: PropertyKey;
};

type ReadsOf<Projection extends LegalSearchProjection> =
  (typeof LEGAL_SEARCH_PROJECTION_READS)[Projection];

/**
 * The fields of `Fields` a projection does not read, derived from the same
 * table the search takes its reads from, so the type of an answer and what
 * the search asked for cannot disagree. A union of projections leaves out
 * what any of them leaves unread.
 */
export type LegalSearchUnreadFields<
  Projection extends LegalSearchProjection,
  Fields extends LegalSearchFieldsByRead,
> =
  | (ReadsOf<Projection>["excerpts"] extends true ? never : Fields["excerpt"])
  | (ReadsOf<Projection>["hitWords"] extends typeof LEGAL_SEARCH_HIT_WORDS.everyHit
      ? never
      : Fields["words"]);

/**
 * Refuses a value that still holds a field `Projection` left unread. Leaving
 * the field out of the answer's type is not enough: a value with more fields
 * than its type is assignable to it, so the function that takes the fields
 * off could return them and compile.
 */
export type LegalSearchUnreadAbsent<
  Projection extends LegalSearchProjection,
  Fields extends LegalSearchFieldsByRead,
> = Partial<Record<LegalSearchUnreadFields<Projection, Fields>, never>>;

/**
 * `Answer` as a caller that named `Projection` receives it: every field no
 * read decides, and of the fields a read decides those `Projection` read.
 * Spelled as the two parts, not as one `Omit`, so code generic in the
 * projection still sees the fields every projection keeps.
 */
export type LegalSearchProjected<
  Answer,
  Projection extends LegalSearchProjection,
  Fields extends LegalSearchFieldsByRead,
> = Omit<Answer, Fields["excerpt"] | Fields["words"]> &
  Pick<
    Answer,
    Extract<
      Exclude<
        Fields["excerpt"] | Fields["words"],
        LegalSearchUnreadFields<Projection, Fields>
      >,
      keyof Answer
    >
  >;

/**
 * The projection a request named, or the default when it named none. The
 * handlers are generic in the projection with the default as their default,
 * so `undefined` reaches here typed as another projection only when a caller
 * spells that projection out as a type argument and then sends none: it gets
 * the default's answer, every field present, of which its type claims fewer.
 */
export function namedLegalSearchProjection<
  Projection extends LegalSearchProjection,
>(projection: Projection | undefined): Projection;
export function namedLegalSearchProjection(
  projection: LegalSearchProjection | undefined,
): LegalSearchProjection {
  return legalSearchProjectionOf(projection);
}
