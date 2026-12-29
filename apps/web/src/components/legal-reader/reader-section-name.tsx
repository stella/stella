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

/** The adjacent section name carries the meaning of this colour. */
export const ReaderSectionDot = ({
  color,
  highlighted = false,
}: {
  color: string;
  highlighted?: boolean;
}) => (
  <span
    aria-hidden="true"
    className="inline-block size-1.5 shrink-0 rounded-full"
    style={{
      backgroundColor: color,
      ...(highlighted && { boxShadow: `0 0 0 2px ${color}` }),
    }}
  />
);
