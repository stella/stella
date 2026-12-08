/**
 * The notes filter bar: it floats over the bottom of the notes column from
 * `lg`, where the column is drawn (below `lg` the notes sit in the text and
 * the bar is not drawn).
 */
export const READER_NOTES_TOOLBAR_CLASS =
  "bg-background/80 supports-[backdrop-filter]:bg-background/55 shadow-floating absolute start-3 bottom-3 z-30 flex items-center overflow-hidden rounded-lg border backdrop-blur-xl max-lg:hidden";

/**
 * The room a note in that column keeps below itself when it is scrolled into
 * view or its field takes focus: the bar's offset and height with a gap, so
 * the bar never covers what was just brought into view (an answer's follow-up
 * field above all).
 */
export const READER_NOTES_TOOLBAR_CLEARANCE_CLASS =
  "lg:scroll-mb-16 lg:[&_textarea]:scroll-mb-16";
