import type { ComponentProps } from "react";

import { ReaderAiLabel } from "@stll/decision-reader/reader-ai-label";
import { AttributedName } from "@stll/ui/attributed-name";

/** The mark on a section heading a model wrote. */
export const sectionAiMark = (label: string) => (
  <ReaderAiLabel context="caseLaw" label={label} />
);

/**
 * The one way the reader's chrome names a section, so a heading a model wrote
 * never stands without its mark.
 */
export const ReaderSectionName = (
  props: Omit<ComponentProps<typeof AttributedName>, "mark">,
) => <AttributedName {...props} mark={sectionAiMark} />;
