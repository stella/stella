import { createContext, useContext } from "react";
import type { ReactNode } from "react";

import { panic } from "better-result";

import { ReaderAiLabel } from "@stll/decision-reader/reader-ai-label";
import { OutlineRail } from "@stll/ui/outline-rail";
import type { OutlineRailProps } from "@stll/ui/outline-rail";

import { useCurrentReaderSection } from "@/components/legal-reader/current-reader-section";
import type {
  CurrentReaderSection,
  ReaderSectionSource,
} from "@/components/legal-reader/current-reader-section";
import { ReaderContentsButton } from "@/components/legal-reader/reader-contents-button";

const ReaderSectionContext = createContext<CurrentReaderSection | null>(null);

/**
 * Follows the section being read, once for everything on the page that names
 * it: the rail's active entry, the top row and the margin. Only those render
 * again when the reader moves into another section, never the document.
 */
export const ReaderSectionProvider = ({
  children,
  ...source
}: ReaderSectionSource & { children: ReactNode }) => (
  <ReaderSectionContext.Provider value={useCurrentReaderSection(source)}>
    {children}
  </ReaderSectionContext.Provider>
);

export const useReaderSection = (): CurrentReaderSection =>
  useContext(ReaderSectionContext) ??
  panic("The current section is read outside its provider");

const sectionAiMark = (label: string) => (
  <ReaderAiLabel context="caseLaw" label={label} />
);

/**
 * The contents rail, its active entry the section being read. The button in
 * the top row opens this same list, so it is there whenever the list is.
 */
export const ReaderSectionRail = (props: OutlineRailProps) => (
  <OutlineRail
    activeId={useReaderSection().current?.id ?? null}
    renderAiMark={sectionAiMark}
    Trigger={ReaderContentsButton}
    {...props}
  />
);
