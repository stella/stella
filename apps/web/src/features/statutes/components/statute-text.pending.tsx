import { FaceLabelPending } from "@stll/ui/control-face";

import {
  READER_BODY_STYLE,
  ReaderParagraphsPending,
} from "@/components/legal-reader/reader-text.pending";

/** The masthead's lines, from the act's citation down to its title. Each size
 *  follows the reader's text size, as the wording under it does. */
export const STATUTE_MASTHEAD_CLASS_NAMES = {
  root: "group relative mb-12 scroll-mt-[var(--reader-anchor-offset)] text-center",
  citation:
    "mb-4 text-[calc(1.55rem*var(--reader-text-scale))] leading-tight font-bold",
  instrument:
    "text-[calc(1.35rem*var(--reader-text-scale))] leading-tight font-bold tracking-wide",
  issuer:
    "mt-2 text-[calc(1.25rem*var(--reader-text-scale))] leading-snug font-semibold",
  date: "mt-3 text-[calc(1.05rem*var(--reader-text-scale))] leading-relaxed",
  title:
    "mt-2 text-[calc(1.15rem*var(--reader-text-scale))] leading-relaxed font-semibold text-balance",
} as const;

/** The loading lines' sizes in rem, the masthead's own. They can be drawn
 *  before `reader.css` sets the text scale, so they state its default. */
export const STATUTE_MASTHEAD_PENDING_REM = {
  citation: 1.55,
  instrument: 1.35,
  title: 1.15,
} as const;

const pendingLineStyle = (line: keyof typeof STATUTE_MASTHEAD_PENDING_REM) => ({
  fontSize: `calc(${String(STATUTE_MASTHEAD_PENDING_REM[line])}rem * var(--reader-text-scale, 1))`,
});

/** The statute's reading column, around its masthead and its blocks. */
export const STATUTE_TEXT_CLASS_NAME =
  "reader-statute text-card-foreground text-start";

/**
 * The masthead before the act is read: the citation, the instrument and the
 * title, each a bar on its own line at its own size. Issuer and date lines
 * are left out: not every act states them, and a bar would claim one.
 */
const StatuteMastheadPending = () => (
  <header className={STATUTE_MASTHEAD_CLASS_NAMES.root}>
    <div
      className={STATUTE_MASTHEAD_CLASS_NAMES.citation}
      style={pendingLineStyle("citation")}
    >
      <FaceLabelPending className="w-40" />
    </div>
    <div
      className={STATUTE_MASTHEAD_CLASS_NAMES.instrument}
      style={pendingLineStyle("instrument")}
    >
      <FaceLabelPending className="w-24" />
    </div>
    <div
      className={STATUTE_MASTHEAD_CLASS_NAMES.title}
      style={pendingLineStyle("title")}
    >
      <FaceLabelPending className="w-72" />
    </div>
  </header>
);

/** `StatuteText` before its act arrives: the masthead, then paragraphs. */
export const StatuteTextPending = () => (
  <div className={STATUTE_TEXT_CLASS_NAME} style={READER_BODY_STYLE}>
    <StatuteMastheadPending />
    <ReaderParagraphsPending />
  </div>
);
