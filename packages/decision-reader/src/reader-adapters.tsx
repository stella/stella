import { createContext, useContext } from "react";
import type { ComponentType, ReactElement, ReactNode } from "react";

import { panic } from "better-result";

import type { ReaderCitationTreatment } from "./citation-treatment";
import type { CollectionBodySource } from "./collection-attribution";
import type { MissingBodyReason } from "./decision-body-state.logic";
import type { ReaderMessageKey } from "./reader-message-types";
import type {
  CitationAnchorSource,
  CitedDecisionTarget,
  CitedProvisionTarget,
  CitedStatuteTarget,
  ProvisionViewPayload,
} from "./reader-types";
import type { TableCopyContent } from "./table-copy";

export type { ReaderMessageKey } from "./reader-message-types";

/** The two parts of a section's byline, each drawn by the section itself. */
export type HeadnoteBylineParts = {
  /** The section's name, handed back to `section` as it is. */
  label: string;
  section: (words: ReactNode) => ReactNode;
  author: (words: ReactNode) => ReactNode;
};

export type ReaderMessages = Record<ReaderMessageKey, string> & {
  sourceAttribution: (
    source: string,
    link: (children: ReactNode) => ReactNode,
  ) => ReactNode;
  dissentByline: (names: readonly string[]) => ReactNode;
  /** A section of top matter and who wrote it, in the order of the reader's
   *  language: `Legal sentence, written by AI`. */
  headnoteByAi: (parts: HeadnoteBylineParts) => ReactNode;
  headnoteByCourt: (
    parts: HeadnoteBylineParts & { court: string },
  ) => ReactNode;
  /** A section whose writer nobody states, with where it was published. */
  headnoteFromSource: (
    parts: HeadnoteBylineParts & { source: string },
  ) => ReactNode;
  courtWordsPublished: (court: string) => ReactNode;
  provisionPartTextUnavailable: (provisionLabel: string) => string;
  provisionEffectiveFrom: (date: string) => string;
  wordingStatedUntil: (dates: { from: string; date: string }) => string;
  statedUntil: (date: string) => string;
  /** A wording whose stated limit leaves it no day, by its start. */
  forceUnknownFrom: (from: string) => string;
  /** The page of the official PDF on which missing words stand. */
  textGapPage: (page: number) => string;
  /** An annotation's control named with the words it sits on, e.g.
   *  `Open answer: “the appeal is admissible”`. */
  openWithQuote: (label: string, quote: string) => string;
  formatValidityDate: (date: string | null) => string | null;
  /** The cited act by number and title, e.g. `89/2012 Sb., Občanský zákoník`. */
  provisionActText: (provision: ProvisionViewPayload) => string;
  /** Labels joined the way the reader's language lists them, abbreviated. */
  formatLabelList: (labels: readonly string[]) => string;
};

export type ReaderDecisionLinkProps = {
  children: ReactNode;
  className?: string | undefined;
  decision: CitedDecisionTarget;
  citation: CitationAnchorSource;
  treatment: ReaderCitationTreatment;
  /** The block whose text names the decision at this link. */
  blockId: string;
};

export type ReaderStatuteLinkProps =
  | { type: "statute"; children: ReactNode; target: CitedStatuteTarget }
  | { type: "provision"; children: ReactNode; provision: CitedProvisionTarget }
  | {
      type: "provision-expansion";
      /** The citations of one provision in one paragraph, sharing a card. */
      citations: readonly CitedProvisionTarget[];
    };

export type ReaderPresentationAdapters = {
  messages: ReaderMessages;
  /**
   * Renders a block's permalink mark with the host's Copy of the block's
   * link: `copy` copies it, and `copied` is true while the mark confirms in
   * place, so the host raises no success toast. Omit when the host cannot
   * copy a permalink; the marks are hidden.
   */
  renderPermalinkCopy?:
    | ((props: {
        anchorId: string;
        render: (state: PermalinkCopyState) => ReactElement;
      }) => ReactElement)
    | undefined;
  /**
   * Renders a table's copy button with the host's rich-text Copy; `contentOf`
   * reads what it copies from the button pressed. Omit when the host cannot
   * write rich text to the clipboard; no button is drawn.
   */
  renderTableCopy?:
    | ((props: {
        className: string;
        contentOf: (button: HTMLElement) => TableCopyContent | null;
        /** The table's own first words, where it has any. */
        name: string | undefined;
      }) => ReactElement)
    | undefined;
};

export type PermalinkCopyState = { copied: boolean; copy: () => void };

export type DecisionReaderAdapters = ReaderPresentationAdapters & {
  /**
   * A collection body's attribution, usually `CollectionAttributionList`
   * with the host's strings. It may suspend: a host can load those strings
   * with the component, off its startup path.
   */
  CollectionAttribution: ComponentType<{ bodySource: CollectionBodySource }>;
  renderDecisionLink: (props: ReaderDecisionLinkProps) => ReactElement;
  renderStatuteLink: (props: ReaderStatuteLinkProps) => ReactElement;
  renderBodyUnavailable: (props: {
    decisionId: string;
    reason: MissingBodyReason;
  }) => ReactNode;
  /** Opens the provision in the side panel beside the text. */
  openProvision: (provision: ProvisionViewPayload) => void;
  /** A router link to the provision on its act's own page. */
  provisionPageLink: (provision: CitedProvisionTarget) => ReactElement;
};

const ReaderPresentationContext =
  createContext<ReaderPresentationAdapters | null>(null);

export const ReaderPresentationProvider = ({
  adapters,
  children,
}: {
  adapters: ReaderPresentationAdapters;
  children: ReactNode;
}) => (
  <ReaderPresentationContext value={adapters}>
    {children}
  </ReaderPresentationContext>
);

export const useReaderPresentation = (): ReaderPresentationAdapters =>
  useContext(ReaderPresentationContext) ??
  panic("ReaderPresentationProvider is required");

const ReaderAdaptersContext = createContext<DecisionReaderAdapters | null>(
  null,
);

export const DecisionReaderProvider = ({
  adapters,
  children,
}: {
  adapters: DecisionReaderAdapters;
  children: ReactNode;
}) => (
  <ReaderPresentationProvider adapters={adapters}>
    <ReaderAdaptersContext value={adapters}>{children}</ReaderAdaptersContext>
  </ReaderPresentationProvider>
);

export const useReaderAdapters = (): DecisionReaderAdapters =>
  useContext(ReaderAdaptersContext) ??
  panic("DecisionReaderProvider is required");

export const useReaderMessages = (): ReaderMessages =>
  useReaderPresentation().messages;
